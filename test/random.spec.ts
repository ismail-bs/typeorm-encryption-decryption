/**
 * Random calls of repositories, on an ordinary and on an encrypted database.
 *
 * TFE_SEED and TFE_OPS choose other and longer runs: use them after a change
 * of the guard, and check first that they find a hole you put in.
 */
import {
  And,
  Any,
  Brackets,
  Equal,
  In,
  IsNull,
  Like,
  MoreThan,
  Not,
  NotBrackets,
  Or,
} from 'typeorm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeAll, isPostgres } from './support/connect';
import {
  attempt,
  clear,
  dump,
  findLeak,
  isRefusal,
  makeTwins,
  randomSource,
  type EntityName,
  type Twin,
} from './support/twins';

const seed = Number(process.env.TFE_SEED ?? 1);
const count = Number(process.env.TFE_OPS ?? 1200);
const { int, chance, pick, list } = randomSource(seed);

let plain: Twin;
let encrypted: Twin;
beforeAll(async () => {
  ({ plain, encrypted } = await makeTwins());
});
afterAll(closeAll);

type Kind = 'id' | 'secret' | 'secretNumber' | 'city' | 'number';
const FIELDS: Record<EntityName, Record<string, Kind>> = {
  User: {
    id: 'id',
    email: 'secret',
    nick: 'secret',
    salary: 'secretNumber',
    city: 'city',
    age: 'number',
  },
  Post: { id: 'id', title: 'secret', email: 'city', stars: 'number' },
  Tag: { a: 'id', label: 'secret', kind: 'city' },
};
const TEXTS = [
  ...[
    'Zx',
    'zxZ',
    'Zx ',
    ' Zx',
    'Zé',
    'Ze\u0301',
    "Zx'y",
    'Zx"y',
    'Z\\x',
    'Z%',
    'Znull',
    'Z$1',
    'Z?',
  ],
  ...['{"Z":1}', 'tfe1.Z', 'Z'.repeat(300), 'Z:x', 'Z😀', ''],
];
const VALUES: Record<Kind, readonly unknown[]> = {
  id: [1, 2, 3, 4, 5, 6, 7, 8],
  secret: TEXTS,
  secretNumber: [0, 1, -1, 100, 2147483647, 7],
  city: ['p', 'q', ''],
  number: [0, 1, 2, 30],
};

/** A condition as data, so that both databases get operator objects of their own. */
type Condition =
  | { is: 'value' | 'equal' | 'more' | 'like'; value: any }
  | { is: 'in' | 'any'; values: any[] }
  | { is: 'null' }
  | { is: 'not'; of: Condition }
  | { is: 'and' | 'or'; parts: Condition[] };

const condition = (kind: Kind, depth = 0): Condition => {
  const value = pick(VALUES[kind]);
  if (kind === 'id') return { is: 'value', value };
  const roll = int(100);
  if (roll < 40) return { is: depth ? 'equal' : 'value', value };
  if (roll < 50) return { is: 'equal', value };
  if (roll < 60) {
    return { is: 'in', values: list(int(4), () => (chance(0.1) ? null : pick(VALUES[kind]))) };
  }
  if (roll < 63 && isPostgres) return { is: 'any', values: list(int(4), () => pick(VALUES[kind])) };
  if (roll < 70) return { is: 'null' };
  if (roll < 85 && depth < 2) return { is: 'not', of: condition(kind, depth + 1) };
  if (roll < 92 && depth < 2) {
    return {
      is: pick(['and', 'or'] as const),
      parts: list(1 + int(3), () => condition(kind, depth + 1)),
    };
  }
  if (roll < 94) return { is: 'more', value };
  if (roll < 96 && typeof value === 'string') return { is: 'like', value };
  return { is: depth ? 'equal' : 'value', value };
};
const build = (condition: Condition): any => {
  switch (condition.is) {
    case 'value':
      return condition.value;
    case 'equal':
      return Equal(condition.value);
    case 'more':
      return MoreThan(condition.value);
    case 'like':
      return Like(condition.value);
    case 'in':
      return In([...condition.values]);
    case 'any':
      return Any([...condition.values]);
    case 'null':
      return IsNull();
    case 'not':
      return Not(build(condition.of));
    case 'and':
      return And(...condition.parts.map(build));
    case 'or':
      return Or(...condition.parts.map(build));
  }
};

type Where = { [field: string]: Condition | { nested: Where } } | Where[];
const where = (name: EntityName, fields: number, relations: boolean): Where => {
  const found: Record<string, Condition | { nested: Where }> = {};
  for (let i = 0; i < fields; i++) {
    const field = pick(Object.keys(FIELDS[name]));
    found[field] = condition(FIELDS[name][field]);
  }
  if (name === 'User' && chance(0.2)) found.profile = { nested: { phone: condition('secret') } };
  if (!relations) return found;
  if (name === 'User') {
    if (chance(0.25)) found.posts = { nested: where('Post', 1 + int(2), false) };
    if (chance(0.15)) found.boss = { nested: where('User', 1, false) };
    if (chance(0.15)) found.tags = { nested: where('Tag', 1, false) };
  }
  if (name === 'Post' && chance(0.4)) found.user = { nested: where('User', 1 + int(2), false) };
  return found;
};
const buildWhere = (given: Where): any =>
  Array.isArray(given)
    ? given.map(buildWhere)
    : Object.fromEntries(
        Object.entries(given).map(([field, item]) => [
          field,
          'nested' in item ? buildWhere(item.nested) : build(item),
        ]),
      );

const row = (name: EntityName, id?: number): any => {
  const found: any = {};
  for (const [field, kind] of Object.entries(FIELDS[name])) {
    if (kind === 'id' || !chance(0.6)) continue;
    const canBeNull = kind !== 'number';
    found[field] = canBeNull && chance(0.15) ? null : pick(VALUES[kind]);
  }
  if (name === 'User' && chance(0.4)) {
    found.profile = { phone: chance(0.2) ? null : pick(TEXTS) };
  }
  if (id === undefined) return found;
  return name === 'Tag' ? { ...found, a: id, b: int(2) } : { ...found, id };
};

const order = (name: EntityName): any => (name === 'Tag' ? { a: 'ASC', b: 'ASC' } : { id: 'ASC' });
const RELATIONS: Record<EntityName, any[]> = {
  User: [undefined, { posts: true }, { boss: true, tags: true }, { posts: true, tags: true }],
  Post: [undefined, { user: true }, { user: { boss: true } }],
  Tag: [undefined],
};

type Action = {
  name: string;
  isRead: boolean;
  run: (twin: Twin) => Promise<unknown>;
  data: unknown;
};

function randomAction(): Action {
  const name = pick(['User', 'User', 'User', 'Post', 'Post', 'Tag'] as const);
  const any = chance(0.2)
    ? list(2, () => where(name, 1 + int(2), true))
    : where(name, 1 + int(2), true);
  const own = where(name, 1 + int(2), false);
  const [first, second] = [where(name, 1, false), where(name, 1, false)];
  const relations = pick(RELATIONS[name]);
  const take = chance(0.3) ? 1 + int(3) : undefined;
  const withDeleted = chance(0.2);
  const strategy = chance(0.3) ? 'query' : 'join';
  const id = 1 + int(8);
  const values = row(name, id);
  const patch = row(name);
  const isEmpty = Object.keys(patch).length === 0;
  const key = name === 'Tag' ? ['a', 'b'] : ['id'];
  const many = [
    ...new Map(
      list(1 + int(3), () => row(name, 1 + int(8))).map((one) => [
        `${one.id} ${one.a} ${one.b}`,
        one,
      ]),
    ).values(),
  ];
  const plainNumber = name === 'User' ? 'age' : 'stars';
  const repo = (twin: Twin) => twin.repo(name);
  const copy = <T>(value: T): T => structuredClone(value);
  const nothing = (): undefined => undefined;
  const load = (twin: Twin) =>
    repo(twin).findOne({ where: name === 'Tag' ? { a: id } : { id }, order: order(name) });

  const reads: Record<string, Action['run']> = {
    find: (twin) =>
      repo(twin).find({
        where: buildWhere(any),
        order: order(name),
        relations,
        take,
        withDeleted,
        relationLoadStrategy: strategy,
      }),
    findAndCount: (twin) =>
      repo(twin).findAndCount({ where: buildWhere(any), order: order(name), relations, take }),
    findOne: (twin) =>
      repo(twin).findOne({ where: buildWhere(any), order: order(name), relations }),
    countBy: (twin) => repo(twin).countBy(buildWhere(any)),
    existsBy: (twin) => repo(twin).existsBy(buildWhere(any)),
    sum: async (twin) =>
      name === 'Tag' ? 0 : Number(await repo(twin).sum(plainNumber as never, buildWhere(any))),
    select: (twin) =>
      repo(twin).find({
        select:
          name === 'User'
            ? { id: true, email: true, profile: { phone: true } }
            : name === 'Post'
              ? { id: true, title: true }
              : { a: true, b: true, label: true },
        where: buildWhere(any),
        order: order(name),
      } as any),
    queryBuilder: (twin) =>
      repo(twin)
        .createQueryBuilder('x')
        .where(buildWhere(own))
        .andWhere(
          new Brackets((inner) => inner.where(buildWhere(first)).orWhere(buildWhere(second))),
        )
        .getMany(),
    notBrackets: (twin) =>
      repo(twin)
        .createQueryBuilder('x')
        .where(
          new NotBrackets((inner) => inner.where(buildWhere(first)).andWhere(buildWhere(second))),
        )
        .getManyAndCount(),
  };
  const writes: Record<string, Action['run']> = {
    insert: (twin) => repo(twin).insert(copy(values)).then(nothing),
    save: (twin) => repo(twin).save(copy(values)).then(nothing),
    saveMany: (twin) => repo(twin).save(copy(many)).then(nothing),
    update: async (twin) =>
      isEmpty ? 0 : (await repo(twin).update(buildWhere(own), copy(patch))).affected,
    delete: async (twin) => (await repo(twin).delete(buildWhere(own))).affected,
    upsert: (twin) =>
      repo(twin)
        .upsert(
          many.map((one) => ({ ...copy(many[0]), ...copy(one) })),
          key,
        )
        .then(nothing),
    loadAndSave: async (twin) => {
      const found = await load(twin);
      if (!found) return 0;
      await repo(twin).save(repo(twin).merge(found, copy(patch)));
      return found;
    },
    saveUnchanged: async (twin) => {
      const found = await load(twin);
      if (!found) return 0;
      twin.wire.length = 0;
      await repo(twin).save(found);
      return twin.wire.filter(({ sql }) => /^update/i.test(sql)).length; // must be none
    },
    graph: async (twin) => {
      const users = twin.repo('User');
      const user = await users.findOne({ where: { id }, relations: { posts: true, tags: true } });
      if (!user) return 0;
      user.posts.sort((a: any, b: any) => a.id - b.id);
      user.tags = await twin.repo('Tag').find({ where: { a: id } });
      if (user.posts[0]) user.posts[0].title = values.title ?? values.nick ?? 'Zx';
      return users.save(user);
    },
    increment: async (twin) =>
      name === 'Tag' ? 0 : (await repo(twin).increment(buildWhere(own), plainNumber, 2)).affected,
    softDelete: (twin) =>
      name === 'User' ? repo(twin).softDelete(buildWhere(own)).then(nothing) : Promise.resolve(),
    restore: (twin) =>
      name === 'User' ? repo(twin).restore(buildWhere(own)).then(nothing) : Promise.resolve(),
    setRelation: (twin) =>
      twin.source
        .createQueryBuilder()
        .relation(twin.Post, 'user')
        .of(id)
        .set(1 + ((id * 3) % 8)),
    transaction: (twin) =>
      twin.source.transaction(async (manager) => {
        const inside = manager.getRepository(twin[name]);
        if (!isEmpty) await inside.update(buildWhere(own), copy(patch) as any);
        const found = await inside.countBy(buildWhere(first));
        if (id < 4) throw new Error(`rolled back ${found}`);
        return found;
      }),
  };
  const isRead = chance(0.6);
  const actions = isRead ? reads : writes;
  const action = pick(Object.keys(actions));
  const data = {
    name,
    any,
    own,
    first,
    second,
    relations,
    take,
    withDeleted,
    strategy,
    id,
    values,
    patch,
    many,
  };
  return { name: action, isRead, run: actions[action], data };
}

async function fill(): Promise<void> {
  await clear(plain);
  await clear(encrypted);
  for (const name of ['User', 'Post', 'Tag'] as const) {
    for (let id = 1; id <= 6; id++) {
      const values = row(name, id);
      if (name === 'Post' && chance(0.8)) values.user = { id: 1 + int(7) };
      if (name === 'User' && chance(0.4)) values.boss = { id: 1 + int(7) };
      for (const twin of [plain, encrypted]) await twin.repo(name).insert(structuredClone(values));
    }
  }
}

it(`gives the same results as ordinary columns (seed ${seed}, ${count} calls)`, async () => {
  const totals = { same: 0, withRows: 0, refused: 0, bothFailed: 0 };
  for (let i = 0; i < count; i++) {
    if (i % 60 === 0) await fill();
    const { name, isRead, run, data } = randomAction();
    const label = `call ${i} ${name} ${JSON.stringify(data)}`;
    encrypted.wire.length = 0;
    const right = await attempt(encrypted, run);
    expect(findLeak(encrypted.wire), label).toBeUndefined();
    if (right.error && isRefusal(right.error)) {
      totals.refused++;
      // Refused in the middle of a transaction or graph: nothing may be left.
      if (!isRead) expect(await dump(encrypted), label).toBe(await dump(plain));
      continue;
    }
    const left = await attempt(plain, run);
    if (left.error) {
      expect(right.error, label).toBeDefined();
      if (/rolled back/.test(left.error.message)) {
        expect(right.error.message, label).toBe(left.error.message);
      }
      totals.bothFailed++;
    } else {
      if (right.error) throw new Error(label, { cause: right.error });
      expect(right.value, label).toBe(left.value);
      totals.same++;
      if (isRead && !['[]', '0', 'false', 'null', '[0,[]]'].includes(left.value as string)) {
        totals.withRows++;
      }
    }
    if (!isRead) expect(await dump(encrypted), label).toBe(await dump(plain));
  }
  if (process.env.TFE_OPS) console.log(JSON.stringify({ seed, ...totals }));
  // The test tests something: most calls are not refused, and many find rows.
  expect(totals.same).toBeGreaterThan(count * 0.6);
  expect(totals.withRows).toBeGreaterThan(count * 0.1);
}, 3_600_000);
