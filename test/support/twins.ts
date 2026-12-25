/**
 * Two databases with the same tables and data: one with ordinary columns, one
 * with encrypted columns. The same action on both must give the same result,
 * or a clear refusal on the encrypted one that changed nothing.
 */
import {
  Column,
  DeleteDateColumn,
  Entity,
  JoinTable,
  ManyToMany,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  VersionColumn,
  type DataSource,
  type ObjectLiteral,
  type Repository,
} from 'typeorm';
import { createEncryption, type Encryption } from '../../src/index';
import { open, type Wire } from './connect';

export interface Twin {
  mode: 'plain' | 'encrypted';
  source: DataSource;
  wire: Wire;
  User: any;
  Post: any;
  Tag: any;
  repo(name: EntityName): Repository<any>;
}
export type EntityName = 'User' | 'Post' | 'Tag';

function entities(enc: Encryption | undefined): Record<EntityName, any> {
  const secret = (type: 'text' | 'number' = 'text', name?: string): PropertyDecorator =>
    enc
      ? enc.Column({
          type,
          searchable: true,
          nullable: true,
          ...(type === 'text' ? { normalize: false as const } : {}),
          ...(name ? { name } : {}),
        })
      : Column({
          ...(type === 'text' ? { type: 'varchar', length: 1000 } : { type: 'int' }),
          nullable: true,
          ...(name ? { name } : {}),
        } as any);
  const noKey = { nullable: true, createForeignKeyConstraints: false };

  class Profile {
    @secret() phone!: string | null;
    @Column({ type: 'varchar', nullable: true, length: 50 }) lang!: string | null;
  }
  @Entity('users')
  class User {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @secret() email!: string | null;
    @secret('text', 'nick_name') nick!: string | null;
    @secret('number') salary!: number | null;
    @Column({ type: 'varchar', nullable: true, length: 50 }) city!: string | null;
    @Column({ type: 'int', default: 0 }) age!: number;
    @VersionColumn() version!: number;
    @DeleteDateColumn() gone!: Date | null;
    @Column(() => Profile) profile!: Profile;
    @OneToMany(() => Post, (post) => post.user, { cascade: true }) posts!: Post[];
    @ManyToOne(() => User, noKey) boss!: User | null;
    @ManyToMany(() => Tag, { cascade: true, createForeignKeyConstraints: false })
    @JoinTable({ name: 'user_tags' })
    tags!: Tag[];
  }
  @Entity('posts')
  class Post {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @secret() title!: string | null;
    /** The name of an encrypted column of another table. */
    @Column({ type: 'varchar', nullable: true, length: 50 }) email!: string | null;
    @Column({ type: 'int', default: 0 }) stars!: number;
    @ManyToOne(() => User, (user) => user.posts, noKey) user!: any;
  }
  @Entity('tags')
  class Tag {
    @PrimaryColumn({ type: 'int' }) a!: number;
    @PrimaryColumn({ type: 'int' }) b!: number;
    @secret() label!: string | null;
    @Column({ type: 'varchar', nullable: true, length: 50 }) kind!: string | null;
  }
  return { User, Post, Tag };
}

export const twinKeys = {
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 9),
};

export async function makeTwins(): Promise<{ plain: Twin; encrypted: Twin }> {
  const make = async (mode: Twin['mode']): Promise<Twin> => {
    const enc = mode === 'encrypted' ? createEncryption(twinKeys) : undefined;
    const classes = entities(enc);
    const { source, wire } = await open(Object.values(classes), enc?.protect, {}, true);
    return { mode, source, wire, ...classes, repo: (name) => source.getRepository(classes[name]) };
  };
  return { plain: await make('plain'), encrypted: await make('encrypted') };
}

export async function clear({ source }: Twin): Promise<void> {
  for (const table of ['user_tags', 'posts', 'tags', 'users']) {
    await source.query(`DELETE FROM ${table}`);
  }
}

/** The same data in the same order, whatever the database made of it. */
export function normalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(normalize);
    return items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }
  if (value instanceof Date) return 'date';
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => [key, normalize(item)]);
    return Object.fromEntries(entries.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));
  }
  return value ?? null;
}

/** Everything in the database, readable. */
export async function dump(twin: Twin): Promise<string> {
  const all: unknown[] = [];
  for (const name of ['User', 'Post', 'Tag'] as const) {
    all.push(
      await twin.repo(name).find({ withDeleted: true, loadRelationIds: name !== 'Tag' } as any),
    );
  }
  return JSON.stringify(all.map(normalize));
}

/** Names of our errors, also when TypeORM or a driver wrapped them. */
export const isRefusal = (error: any): boolean =>
  [error, error?.driverError, error?.cause].some((one) => /^ERR_TFE_/.test(String(one?.code)));

const STORED = /^tfe1\.([0-9a-f]{32}\.([0-9a-f]{8}\.k1\.[\w-]+)?|\.\.k1\.[\w-]+)$/;

/**
 * The first statement with a readable value of an encrypted column. The tests
 * use "Z" in these values, and nowhere else.
 */
export function findLeak(wire: Wire): string | undefined {
  const isLeak = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(isLeak);
    if (typeof value === 'string') return value.includes('Z') && !STORED.test(value);
    if (value instanceof Date) return false;
    return typeof value === 'object' && value !== null;
  };
  const found = wire.find(({ sql, params }) => sql.includes('Z') || params.some(isLeak));
  return found && `${found.sql} ${JSON.stringify(found.params)}`;
}

/** The same random numbers for the same seed. */
export function randomSource(seed: number) {
  let state = (seed * 7919 + 1) | 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number): number => Math.floor(next() * below);
  return {
    int,
    chance: (probability: number): boolean => next() < probability,
    pick: <T>(items: readonly T[]): T => items[int(items.length)],
    list: <T>(length: number, make: () => T): T[] => Array.from({ length }, make),
  };
}

/** What one twin did: a value or an error. */
export async function attempt(
  twin: Twin,
  action: (twin: Twin) => Promise<unknown>,
): Promise<{ value?: string; error?: any }> {
  try {
    return { value: JSON.stringify(normalize(await action(twin))) };
  } catch (error) {
    return { error };
  }
}

export type { ObjectLiteral };
