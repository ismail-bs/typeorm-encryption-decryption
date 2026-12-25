/**
 * The query guard: decides for every statement whether it is right on
 * encrypted data, and rewrites searches to use the hash column.
 *
 * Responsibility: `compile()` reads a statement and returns a plan, or throws.
 * `applyPlan()` puts the values in. Knows nothing about TypeORM.
 * Depends on: `sql.ts`, `columns.ts`, `errors.ts`. Used by: `protect.ts`.
 *
 * The rule: a statement that names a table with encrypted columns must consist
 * of forms that are known to be right. Everything else is an error. A new
 * feature of TypeORM or a database is then a refused query that can be added
 * later, not a leak or a wrong result.
 *
 * What is known to be right for an encrypted column:
 * - `col = ?`, `col <> ?`, `col [NOT] IN (?, ?)`, `col = ANY(?)` as a complete
 *   condition: compares the hash column instead;
 * - `col IS [NOT] NULL`, `COUNT(col)`;
 * - reading it in the select list, also of a subquery in FROM as long as nothing
 *   outside uses the result;
 * - writing a value that the transformer sealed, NULL, or the new value of an
 *   upsert.
 */
import { SealedValue, type EncryptedColumn } from './columns';
import { HASH_COLUMN_LENGTH } from './crypto';
import { UnsupportedQueryError } from './errors';
import { tokenize, type Dialect, type Token } from './sql';

/** A table, as far as the guard must know it. */
export interface GuardedTable {
  name: string;
  schema: string | undefined;
  /** Encrypted columns by their name in the database. Empty: an ordinary table with the name of an encrypted one. */
  columns: Map<string, EncryptedColumn>;
  /** All the ways in which entities write it: "users", "public.users". */
  paths?: Set<string>;
  /** Columns of the primary key. */
  keys?: string[];
  /** The names of all columns, also of ordinary ones. */
  names?: Set<string>;
}

/** All tables with encrypted columns of one data source, and those with the same name. */
export interface Schema {
  dialect: Dialect;
  tables: GuardedTable[];
  /** Where the database looks for a table without a schema in front. */
  defaultSchema?: string;
}

/** One condition to replace: `prefix` + hash column + operator + values. */
interface Search {
  kind: 'search';
  start: number;
  end: number;
  /** `"User".`, or empty. */
  prefix: string;
  column: EncryptedColumn;
  operator: '=' | '<>' | 'IN' | 'NOT IN' | 'ANY';
  params: number[];
}

/** The column of `ON CONFLICT (email)`. */
interface Target {
  kind: 'target';
  start: number;
  end: number;
  column: EncryptedColumn;
}

/** A parameter outside of a search. `column`: must be a sealed value of it. */
interface Param {
  kind: 'param';
  start: number;
  end: number;
  index: number;
  column: EncryptedColumn | undefined;
  /** Must be a hash of this column. */
  hashOf: EncryptedColumn | undefined;
}

/** What to do with a statement, for any values. */
export interface Plan {
  parts: (Search | Target | Param)[];
  /** Whether it is a statement on a table with encrypted columns. */
  guarded: boolean;
  /** Encrypted columns whose hash column the statement relies on. */
  uses: Set<EncryptedColumn>;
  /** An upsert: right only while there is one search key. */
  upserts: Set<EncryptedColumn>;
  /** MySQL stores '' instead of a missing value in a NOT NULL column. */
  ignores?: boolean;
  /** Places of parameters that nothing of a table is compared with, as in `? IS NULL`. */
  alone?: Set<number>;
}

type Clause =
  | 'none'
  | 'expression'
  | 'select'
  | 'from'
  | 'where'
  | 'on'
  | 'group'
  | 'order'
  | 'having'
  | 'returning'
  | 'set'
  | 'into'
  | 'values'
  | 'conflict'
  | 'tail';

const EMPTY: Plan = { parts: [], guarded: false, uses: new Set(), upserts: new Set() };

/**
 * Words that can be names without quotes, so an encrypted column can have them.
 * Then they count as keywords only in the places that `isPhrase()` knows.
 */
const SOFT_WORDS = new Set(
  'conflict do nothing duplicate first last ignore share skip locked nowait only explain replace nulls recursive of over partition key'.split(
    ' ',
  ),
);
const SCHEMA_CHANGE =
  /^(create|alter|drop|comment|truncate|rename|analyze|vacuum|pragma|lock|show|describe|start|commit|rollback|savepoint|release|begin|reindex|optimize|grant|revoke)$/;

export const quoteName = (name: string, dialect: Dialect): string => {
  const quote = dialect === 'mysql' ? '`' : '"';
  return quote + name.replaceAll(quote, quote + quote) + quote;
};

/** The database's own expression for the hash column. */
export const hashExpression = (column: string, dialect: Dialect, length: number): string =>
  dialect === 'sqlite'
    ? `substr(${quoteName(column, dialect)}, 1, ${length})`
    : `left(${quoteName(column, dialect)}, ${length})`;

/**
 * Whether the text can have this name in it as a word. Only a first, fast look:
 * most statements of an application have nothing to do with encrypted tables.
 */
function hasName(text: string, name: string): boolean {
  const isWord = (char: string | undefined): boolean => /^[\w$\u0080-\uffff]$/.test(char ?? '');
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    const startsInWord = isWord(name[0]) && isWord(text[at - 1]);
    const endsInWord = isWord(name.at(-1)) && isWord(text[end]);
    if (!startsInWord && !endsInWord) return true;
  }
  return false;
}

/** Reads a statement. Throws `UnsupportedQueryError` if it is not known to be right. */
export function compile(sql: string, schema: Schema): Plan {
  return readStatement(sql, schema)?.plan() ?? EMPTY;
}

/** Whether a statement, such as the one of a view, reads a table with encrypted columns. */
export function usesEncryptedTable(sql: string, schema: Schema): boolean {
  try {
    return readStatement(sql, schema)?.isGuarded() ?? false;
  } catch {
    return true; // it cannot be read, so it could
  }
}

function readStatement(sql: string, schema: Schema): Statement | undefined {
  const encrypted = schema.tables.filter(({ columns }) => columns.size > 0);
  if (encrypted.length === 0) return undefined;
  // A quote inside a name is written twice.
  const text = sql.toLowerCase().replace(/(["`\]])\1/g, '$1');
  const isNamed = encrypted.some(({ name }) => hasName(text, name.toLowerCase()));
  // PostgreSQL: U&"\0075sers" is "users". tokenize() refuses it.
  const isHidden = schema.dialect === 'postgres' && /u&["']/.test(text);
  return isNamed || isHidden ? new Statement(sql, schema) : undefined;
}

class Statement {
  private readonly tokens: Token[];
  private readonly clauses: Clause[] = [];
  /** AND that belongs to BETWEEN, so it does not start a new condition. */
  private readonly rangeAnds = new Set<number>();
  /** Tokens that name a table or an alias of one. */
  private readonly sourceTokens = new Set<number>();
  /** Alias or table name, in lower case, to what it can mean. */
  private readonly sources = new Map<string, Set<GuardedTable | 'ordinary' | 'derived'>>();
  private sourceCount = 0;
  /** Columns that were already judged as part of something bigger. */
  private readonly done = new Set<number>();
  /** Names given to encrypted values in a select list. */
  private readonly carriers = new Set<string>();
  private readonly carrierTokens = new Set<number>();
  private readonly writes = new Map<number, EncryptedColumn>();
  /** Parameters that are compared with a hash column. */
  private readonly hashes = new Map<number, EncryptedColumn>();
  private readonly searches: (Search | Target)[] = [];
  private readonly result: Plan = {
    parts: [],
    guarded: true,
    uses: new Set(),
    upserts: new Set(),
  };
  private readonly encryptedNames: Set<string>;
  /** Words that start a clause here, and that can also be the name of a column. */
  private readonly clauseWords = new Set<number>();
  /** Answers of isAloneInCondition() by token. */
  private readonly alone: boolean[] = [];
  private readonly into: number;
  /** Something that is only a problem if a table with encrypted columns is used. */
  private doubt?: () => never;

  constructor(
    private readonly sql: string,
    private readonly schema: Schema,
  ) {
    this.tokens = tokenize(sql, schema.dialect, (what) => {
      this.doubt ??= () => {
        throw new UnsupportedQueryError(
          `A statement on a table with encrypted columns ${what}, so it cannot be checked.`,
        );
      };
    });
    while (this.op(this.tokens.length - 1, ';')) this.tokens.pop();
    if (schema.dialect === 'postgres') this.dropComments();
    this.encryptedNames = new Set(
      schema.tables.flatMap(({ columns }) => [...columns.keys()].map((name) => name.toLowerCase())),
    );
    this.into = this.tokens.findIndex((_, i) => this.word(i, 'into'));
    this.findClauses();
  }

  /**
   * PostgreSQL: TypeORM creates a table and its comments in one text:
   * `CREATE TABLE ...; COMMENT ON COLUMN ... IS '...'`
   * Exactly this form cannot do anything else, so the statement in front of it
   * is judged alone.
   */
  private dropComments(): void {
    const { tokens } = this;
    const is = (at: number, text: string): boolean =>
      tokens[at]?.kind === 'word' && tokens[at].text === text;
    if (!is(0, 'create')) return;
    for (;;) {
      let start = tokens.length;
      while (start > 0 && !this.op(start - 1, ';')) start--;
      if (start === 0 || !is(start, 'comment') || !is(start + 1, 'on')) return;
      if (!is(start + 2, 'column') && !is(start + 2, 'table')) return;
      let end = start + 3;
      while (tokens[end]?.kind === 'name' && this.op(end + 1, '.')) end += 2;
      const isWhole =
        tokens[end]?.kind === 'name' &&
        is(end + 1, 'is') &&
        (tokens[end + 2]?.kind === 'string' || is(end + 2, 'null')) &&
        end + 3 === tokens.length;
      if (!isWhole) return;
      tokens.length = start - 1;
    }
  }

  /** Whether the statement uses a table with encrypted columns. */
  isGuarded(): boolean {
    // PostgreSQL: the name of a channel, not of a table
    const isChannel = this.word(0, 'listen', 'notify', 'unlisten');
    if (isChannel && !this.tokens.some((_, i) => this.op(i, ';'))) return false;
    return this.tokens.some((_, i) => this.isTablePlace(i) && this.tableAt(i));
  }

  plan(): Plan {
    const { tokens } = this;
    this.checkTablesInTexts();
    if (!this.isGuarded()) {
      // DO $$ ... $$, PREPARE x FROM '...': a program as a text, and a table with
      // encrypted columns is named in it.
      const isProgram =
        this.word(0, 'do', 'prepare', 'execute') ||
        (this.word(0, 'create') &&
          tokens.some((_, i) => this.word(i, 'function', 'procedure', 'trigger', 'event')));
      if (isProgram && tokens.some((token) => token.kind === 'string' && this.names(token.text))) {
        this.refuse('a program in a text that names it');
      }
      return EMPTY;
    }
    if (tokens.some((_, i) => this.op(i, ';'))) this.refuse('several statements in one text');
    this.checkColumnsInTexts();
    if (this.isSchemaChange()) {
      this.checkSchemaChange();
      return EMPTY;
    }
    this.doubt?.();
    if (
      !this.word(0, 'select', 'insert', 'update', 'delete', 'replace', 'explain') &&
      !this.op(0, '(')
    ) {
      this.refuse(`${tokens[0].text.toUpperCase()} on it`);
    }
    if (this.isTableCopy()) return EMPTY;
    for (const [i] of tokens.entries()) {
      if (
        this.word(i, 'union', 'intersect', 'except', 'minus', 'natural', 'merge', 'with', 'window')
      ) {
        this.refuse(`${tokens[i].text.toUpperCase()} together with it`);
      }
    }
    this.findSources();
    this.result.ignores = this.isIgnoring();
    this.checkInsert();
    tokens.forEach((_, i) => {
      this.checkColumn(i);
      this.checkHashColumn(i);
    });
    this.checkCarriers();
    this.collect();
    return this.result;
  }

  // --- Small questions about tokens -----------------------------------------

  /** Whether token i is one of these keywords. */
  private word(i: number, ...words: string[]): boolean {
    const token = this.tokens[i];
    if (token?.kind !== 'word' || !words.includes(token.text)) return false;
    // MySQL reads every word after a dot as a name: "FROM main.group, users"
    if (this.op(i - 1, '.')) return false;
    // "first.name": an alias. But MariaDB accepts "FROM .users".
    if (this.op(i + 1, '.') && !NEVER_A_TABLE.has(token.text) && token.text !== 'update') {
      return false;
    }
    if (!SOFT_WORDS.has(token.text) || !this.encryptedNames.has(token.text)) return true;
    return this.isPhrase(i) || this.isLock(i);
  }

  /** The words around token i make it a keyword, whatever columns there are: ON DUPLICATE KEY. */
  private isPhrase(i: number): boolean {
    const is = (at: number, ...words: string[]): boolean =>
      this.tokens[at]?.kind === 'word' && words.includes(this.tokens[at].text);
    switch (this.tokens[i].text) {
      case 'conflict':
        return is(i - 1, 'on') && (this.op(i + 1, '(') || is(i + 1, 'do', 'on'));
      case 'duplicate':
        return is(i - 1, 'on') && is(i + 1, 'key');
      case 'do':
        return is(i + 1, 'update', 'nothing');
      case 'nothing':
        return is(i - 1, 'do');
      case 'key':
        return is(i - 1, 'duplicate', 'primary', 'foreign', 'unique');
      case 'ignore':
        return i <= 2 && is(0, 'insert', 'update', 'delete');
      case 'nulls':
        return is(i + 1, 'first', 'last');
      case 'first':
      case 'last':
        return is(i - 1, 'nulls', 'fetch');
      case 'replace':
      case 'explain':
        return i === 0;
      case 'share':
        return is(i - 1, 'for', 'key', 'in');
      case 'skip':
        return is(i + 1, 'locked');
      case 'locked':
        return is(i - 1, 'skip');
      case 'nowait':
        return is(i - 1, 'update', 'share');
      default:
        return false;
    }
  }

  /**
   * Whether token i is a word of the statement itself, so that it cannot be a
   * column of this name: FROM, and a column "from". TypeORM writes all names in
   * quotes, but a statement of the application can have `WHERE set = ?`. So a
   * word that the database accepts as a name counts only where a name cannot be.
   */
  private isGrammar(i: number): boolean {
    const { kind, text } = this.tokens[i];
    if (kind !== 'word' || this.op(i - 1, '.')) return false;
    if (i === 0 || RESERVED.has(text) || this.isLock(i)) return true;
    // What is compared or calculated with is a value: SELECT HIGH_PRIORITY first = 'x'
    const next = this.tokens[i + 1];
    if (next?.kind === 'op' && !AFTER_A_KEYWORD.has(next.text)) return false;
    if (this.clauseWords.has(i)) return true;
    // COUNT(...), $1::text
    if (this.op(i + 1, '(') || this.op(i - 1, '::')) return true;
    if (SOFT_WORDS.has(text) && this.isPhrase(i)) return true;
    const before = this.tokens[i - 1];
    if (before.kind === 'word') {
      if (text === 'by') return ['order', 'group'].includes(before.text);
      if (before.text === 'by' || !OPERATOR_WORDS.has(text)) return false;
      if (SELECT_MODIFIERS.has(before.text)) return false;
      // Two words of the statement in a row. No database accepts these as names.
      if (text === 'when' && before.text === 'case') return true;
      if (text === 'all' && before.text === 'select') return true;
      // name NOT LIKE ?, but WHERE NOT like = ?
      if (before.text === 'not') return this.endsValue(i - 2);
      return !BEFORE_A_VALUE.has(before.text) || !this.isGrammar(i - 1);
    }
    // "id" DESC, ? IS NULL: directly after a value there is no room for another one.
    return OPERATOR_WORDS.has(text) && this.endsValue(i - 1);
  }

  /** FOR NO KEY UPDATE, and columns "no" and "key". */
  private isLock(i: number): boolean {
    return LOCKS.some((words) =>
      words.some((_, at) =>
        words.every((word, n) => {
          const token = this.tokens[i - at + n];
          return token?.kind === 'word' && token.text === word;
        }),
      ),
    );
  }

  /** Only where no value can be: not in WHERE (set) = ?, or OR offset IS NULL. */
  private addClauseWord(i: number): void {
    const before = this.tokens[i - 1];
    const isAfterValue =
      before?.kind === 'word'
        ? !(BEFORE_A_VALUE.has(before.text) && this.isGrammar(i - 1))
        : this.endsValue(i - 1);
    if (isAfterValue) this.clauseWords.add(i);
  }

  /** Whether a value, such as a name, a parameter or something in brackets, ends at token i. */
  private endsValue(i: number): boolean {
    const token = this.tokens[i];
    if (token === undefined) return false;
    if (token.kind === 'word') {
      if (SELECT_MODIFIERS.has(token.text)) return false;
      return !this.isGrammar(i) || RESERVED_VALUES.has(token.text);
    }
    if (token.kind !== 'op') return true;
    // Not after DISTINCT ON (...), where the select list starts.
    const isDistinctOn = this.word(token.pair - 1, 'on') && this.word(token.pair - 2, 'distinct');
    return token.text === ')' && !isDistinctOn;
  }

  private op(i: number, text: string): boolean {
    const token = this.tokens[i];
    return token?.kind === 'op' && token.text === text;
  }

  private isName(i: number): boolean {
    const kind = this.tokens[i]?.kind;
    return kind === 'name' || (kind === 'word' && !this.isKeyword(i));
  }

  private isKeyword(i: number): boolean {
    return this.word(i, ...KEYWORDS);
  }

  /** Whether token i can mean this name in the database. */
  private means(i: number, name: string): boolean {
    const token = this.tokens[i];
    if (token?.kind === 'name') {
      return (
        token.text === name ||
        // Only PostgreSQL tells quoted names apart by their letter case.
        (this.schema.dialect !== 'postgres' && token.text.toLowerCase() === name.toLowerCase())
      );
    }
    return token?.kind === 'word' && token.text === name.toLowerCase();
  }

  /** The table with encrypted columns that token i names, if it is the name of one. */
  private tableAt(i: number): GuardedTable | undefined {
    if (this.tokens[i]?.kind !== 'name' && this.tokens[i]?.kind !== 'word') return undefined;
    if (this.isReserved(i)) return undefined;
    if (this.op(i - 1, '.') && SYSTEM_SCHEMAS.has(this.tokens[i - 2]?.text.toLowerCase())) {
      return undefined; // information_schema.tables, and an entity called "tables"
    }
    let found = this.schema.tables.filter(({ name }) => this.means(i, name));
    if (!found.some(({ columns }) => columns.size > 0)) return undefined;
    if (found.length > 1) {
      const inSchema = found.filter((table) => table.schema && this.means(i - 2, table.schema));
      // Without a schema in front, or with one that no entity names: the entity without a schema.
      const isQualified = this.op(i - 1, '.') && inSchema.length > 0;
      const own = found.filter(
        ({ schema }) => schema === undefined || schema === this.schema.defaultSchema,
      );
      if (isQualified) found = inSchema;
      else if (own.length > 0) found = own;
    }
    if (found.length > 1) {
      this.refuse(
        `the name "${found[0].name}", which more than one schema has: write the schema in front`,
      );
    }
    return found[0].columns.size > 0 ? found[0] : undefined;
  }

  /**
   * Whether a name at token i would be the name of a table, and not of a column
   * or alias. Applications have tables called "order", "user" or "status", and
   * columns with these names in other tables.
   */
  private isTablePlace(i: number): boolean {
    const { tokens, clauses } = this;
    const { kind, text, up } = tokens[i];
    if ((kind !== 'name' && kind !== 'word') || this.op(i + 1, '.')) return false;
    if (this.isReserved(i)) return false;
    let first = i;
    while (this.op(first - 1, '.')) {
      first -= 2;
      // "FROM . users": MariaDB accepts it.
      if (tokens[first]?.kind !== 'name' && (first < 0 || this.isKeyword(first))) return true;
    }
    const before = first - 1;
    if (tokens[before]?.kind === 'word' && BEFORE_A_TABLE.has(tokens[before].text)) {
      return !this.isOtherUse(before);
    }
    if (this.op(before - 1, '{')) return true; // MySQL: { OJ users ... }, with any word
    if (this.word(before, 'on') && this.isSchemaChange()) return true;
    const clause = clauses[i];
    if (clause === 'tail') {
      // "FROM posts limit, users" in a database where the word can be an alias.
      // Not: FOR UPDATE OF posts, users
      let start = i;
      while (start > 0 && !this.word(start, 'limit', 'offset', 'fetch', 'for')) start--;
      const isLock = tokens.slice(start, i).some((_, at) => this.word(start + at, 'of'));
      return this.op(before, ',') && !isLock;
    }
    if (clause !== 'from' && clause !== 'into' && clause !== 'none') return false;
    if (up >= 0) {
      // INSERT INTO posts (user), JOIN posts USING (user)
      if (clauses[up] === 'into' || this.isColumnList(up)) return false;
    }
    const isSeparated = this.op(before, ',') || this.op(before, '(');
    if (kind === 'word' && OFTEN_A_KEYWORD.has(text)) return isSeparated;
    if (isSeparated || clause === 'none') return true;
    // FROM posts "user", FROM posts AS "user", FROM (SELECT ...) "user"
    return !(this.word(before, 'as') || this.op(before, ')') || this.isName(before));
  }

  /** JOIN posts USING (id), USE INDEX (name). But DELETE FROM a USING (b, c) has tables. */
  private isColumnList(bracket: number): boolean {
    if (this.word(bracket - 1, 'index', 'key', 'by')) return true;
    if (!this.word(bracket - 1, 'using')) return false;
    const before = this.tokens.slice(0, bracket).map((_, i) => i);
    return !this.word(0, 'delete', 'merge') || before.some((i) => this.word(i, 'join'));
  }

  /** After a dot, MySQL reads every word as a name: "main.order". */
  private isReserved(i: number): boolean {
    const { kind, text } = this.tokens[i];
    return kind === 'word' && NEVER_A_TABLE.has(text) && !this.op(i - 1, '.');
  }

  /** Words that a table follows in most places, but not here. */
  private isOtherUse(i: number): boolean {
    // ON DUPLICATE KEY UPDATE x = 1, FOR UPDATE, ON UPDATE CASCADE, and DO UPDATE
    // SET x = 1. But CREATE RULE ... DO UPDATE users is a statement of its own.
    if (this.word(i, 'update')) {
      const isUpsert = this.tokens.some((_, at) => this.word(at, 'conflict'));
      return this.word(i - 1, 'key', 'for', 'on') || (this.word(i - 1, 'do') && isUpsert);
    }
    // x IN users. The others need brackets, and have POSITION('a' IN status).
    if (this.word(i, 'in')) return this.schema.dialect !== 'sqlite';
    if (!this.word(i, 'from')) return false;
    return (this.word(i - 1, 'distinct') && this.word(i - 2, 'is', 'not')) || this.isInFunction(i);
  }

  private isSchemaChange(): boolean {
    return this.tokens[0].kind === 'word' && SCHEMA_CHANGE.test(this.tokens[0].text);
  }

  private refuse(what: string): never {
    const names = this.schema.tables
      .filter(({ columns }) => columns.size > 0)
      .filter((_, index, all) => this.tokens.some((_t, i) => this.means(i, all[index].name)))
      .map(({ name }) => name);
    throw new UnsupportedQueryError(
      `Not possible with encrypted columns (table ${names.join(', ') || 'unknown'}): ${what}.`,
    );
  }

  private refuseColumn(column: EncryptedColumn, why: string): never {
    throw new UnsupportedQueryError(`${column.context} is encrypted, so ${why}.`);
  }

  // --- Statements that are judged as a whole ----------------------------------

  private names(text: string): boolean {
    return this.schema.tables.some(
      ({ name, columns }) => columns.size > 0 && hasName(text.toLowerCase(), name.toLowerCase()),
    );
  }

  /** SQLite accepts FROM 'users', and MySQL with the setting ANSI_QUOTES FROM "users". */
  private checkTablesInTexts(): void {
    this.tokens.forEach((token, i) => {
      if (token.kind !== 'string') return;
      const isTable = this.schema.tables.some(
        ({ name, columns }) => columns.size > 0 && name.toLowerCase() === token.text.toLowerCase(),
      );
      const before = this.tokens[i - 1];
      const isPlace =
        this.op(i - 1, '.') ||
        (before?.kind === 'word' && BEFORE_A_TABLE.has(before.text)) ||
        (this.clauses[i] === 'from' && (this.op(i - 1, ',') || this.op(i - 1, '(')));
      if (isTable && isPlace) this.refuse('a text used as a name');
    });
  }

  private isOwnName(name: string): boolean {
    return this.schema.tables.some(({ columns }) =>
      [...columns.values()].some((column) =>
        [column.name, column.hashColumn].some((own) => own?.toLowerCase() === name),
      ),
    );
  }

  /** The same for columns, in a statement on a table with encrypted columns. */
  private checkColumnsInTexts(): void {
    const { tokens } = this;
    tokens.forEach((token, i) => {
      if (token.kind !== 'string') return;
      // MySQL reads "email" as a text, or as a name with the setting ANSI_QUOTES.
      const doubleQuoted = this.schema.dialect === 'mysql' && this.sql[token.start] === '"';
      if (doubleQuoted && this.isOwnName(token.text.toLowerCase())) {
        this.refuse('a name in double quotes: in MySQL and MariaDB write it with backticks');
      }
      // SQLite: UPDATE users SET 'email' = ?, also SET ('email', 'age') = (?, ?)
      const end = token.up >= 0 ? tokens[token.up].pair : i;
      const isAssigned =
        this.clauses[i] === 'set' &&
        this.op(end + 1, '=') &&
        (token.up >= 0 || this.word(i - 1, 'set') || this.op(i - 1, ','));
      const isInSet = token.up >= 0 && this.clauses[token.up] === 'set' && this.op(end + 1, '=');
      if (this.op(i - 1, '.') || isAssigned || isInSet) this.refuse('a text used as a name');
    });
  }

  /**
   * TypeORM changes SQLite tables by copying the rows to a new table and back.
   * Moves stored texts as they are, so it is right if every encrypted column
   * goes to the column with its name, or to one that is renamed.
   */
  private isTableCopy(): boolean {
    if (!this.word(0, 'insert') || !this.word(1, 'into')) return false;
    let i = 2;
    const table = (): { name: string; table?: GuardedTable } | undefined => {
      while (this.op(i + 1, '.')) i += 2;
      if (!this.isName(i)) return undefined;
      const found = { name: this.tokens[i].text, table: this.tableAt(i) };
      i++;
      return found;
    };
    const names = (end: (at: number) => boolean): string[] | undefined => {
      const found: string[] = [];
      for (; !end(i); i += this.op(i + 1, ',') ? 2 : 1) {
        if (!this.isName(i) || (!this.op(i + 1, ',') && !end(i + 1))) return undefined;
        found.push(this.tokens[i].text);
      }
      return found;
    };
    const to = table();
    if (!to || !this.op(i, '(')) return false;
    const close = this.tokens[i++].pair;
    const target = names((at) => at === close);
    i = close + 1;
    if (!target || !this.word(i++, 'select')) return false;
    const source = names((at) => at >= this.tokens.length || this.word(at, 'from'));
    if (!source || !this.word(i++, 'from')) return false;
    const from = table();
    if (!from || i !== this.tokens.length || source.length !== target.length) return false;
    const encrypted = (to.table ?? from.table)?.columns;
    const isPair = to.name === `temporary_${from.name}` || from.name === `temporary_${to.name}`;
    return (
      isPair &&
      encrypted !== undefined &&
      target.every(
        (name, at) =>
          name === source[at] ||
          (!encrypted.has(name) && !encrypted.has(source[at])) ||
          (!source.includes(name) && !target.includes(source[at])),
      )
    );
  }

  /**
   * In a schema change: whether token i belongs to the type or the comment of a
   * column, as in `"format" text DEFAULT 'md'`, and not to a column "text".
   * TypeORM writes all names in quotes, so what follows one without is the type.
   */
  private isType(i: number): boolean {
    if (this.tokens[i].kind !== 'word') return false;
    const before = this.tokens[i - 1];
    // `x` varchar(9) COMMENT 'text' DEFAULT 'y'
    if (this.word(i, 'comment') && this.tokens[i + 1]?.kind === 'string') return true;
    // double precision, time with time zone, character varying
    if (this.word(i - 1, 'double', 'with', 'without', 'character')) return true;
    // MySQL: CHANGE `old` text longtext
    const isChange = this.word(i - 2, 'change') || this.word(i - 3, 'change');
    return before?.kind === 'name' && !isChange;
  }

  /** CREATE, ALTER and so on. Checks only what would work and be wrong later. */
  private checkSchemaChange(): void {
    const { tokens } = this;
    if (this.word(0, 'create')) {
      // A view, trigger or function would work with ciphertext, or write plain values.
      const has = (...words: string[]): boolean => tokens.some((_, i) => this.word(i, ...words));
      if (
        has('view', 'trigger', 'function', 'procedure', 'rule', 'event', 'select') ||
        // CREATE TABLE copy AS TABLE users
        tokens.some((_, i) => this.word(i, 'as') && this.word(i + 1, 'table'))
      ) {
        this.refuse('a view, trigger, function or table made from it');
      }
    }
    const unique = tokens.findIndex((_, i) => this.word(i, 'unique'));
    // ALTER COLUMN email TYPE text USING lower(email). Not: UNIQUE USING INDEX, USING btree (...)
    const type = tokens.findIndex((_, i) => this.word(i, 'type'));
    const using = tokens.findIndex((_, i) => this.word(i, 'using') && type >= 0 && i > type);
    tokens.forEach((token, i) => {
      const column = this.schema.tables
        .flatMap(({ columns }) => [...columns])
        .find(([name]) => !this.isGrammar(i) && !this.isType(i) && this.means(i, name))?.[1];
      if (!column || !tokens.some((_, at) => this.tableAt(at)?.columns.has(column.name))) return;
      for (let at = i + 1; at < tokens.length && tokens[at].up >= token.up; at++) {
        if (tokens[at].up !== token.up) continue;
        if (this.op(at, ',')) break;
        const isDefault = this.word(at, 'default') && !this.word(at - 1, 'drop');
        if (isDefault && !this.word(at + 1, 'null')) {
          this.refuseColumn(column, 'a DEFAULT would be stored as a readable value');
        }
      }
      if (this.word(0, 'alter') && using >= 0 && i > using) {
        this.refuseColumn(column, 'USING would change the stored text and make it unreadable');
      }
      if (this.isCalculated(i, column)) {
        this.refuseColumn(column, 'a CHECK or a generated column cannot read it');
      }
      // CREATE UNIQUE INDEX ... (email), ADD UNIQUE (email)
      const inList = token.up > 0 && (this.op(i - 1, '(') || this.op(i - 1, ','));
      if (inList && unique >= 0 && unique < token.up && !this.isCreateTableList(token.up)) {
        this.refuseColumn(
          column,
          'UNIQUE on it never finds a duplicate: use @enc.Column({ unique: true })',
        );
      }
    });
  }

  /** In CHECK (...) or AS (...), except for the hash column that this package adds. */
  private isCalculated(i: number, column: EncryptedColumn): boolean {
    for (let at = this.tokens[i].up; at >= 0; at = this.tokens[at].up) {
      if (this.word(at - 1, 'check')) return true;
      if (this.word(at - 1, 'as')) {
        const found = this.sql.slice(this.tokens[at].end, this.tokens[this.tokens[at].pair].start);
        const own = hashExpression(column.name, this.schema.dialect, HASH_COLUMN_LENGTH);
        const compact = (text: string): string => text.toLowerCase().replace(/[\s"`]/g, '');
        return compact(found) !== compact(own);
      }
    }
    return false;
  }

  /** Whether a bracket holds the columns of CREATE TABLE. */
  private isCreateTableList(bracket: number): boolean {
    return (
      this.word(0, 'create') && this.tableAt(bracket - 1) !== undefined && !this.hasIndexWord()
    );
  }

  private hasIndexWord(): boolean {
    return this.tokens.slice(0, 4).some((_, i) => this.word(i, 'index'));
  }

  // --- Clauses and tables ------------------------------------------------------

  /**
   * Which clause every token is in. Many words that start a clause can also be a
   * name without quotes ("FROM posts offset, users"), and a comma then decides
   * whether "users" is a table. So a word counts only where it can be a keyword.
   */
  private findClauses(): void {
    const { tokens, clauses } = this;
    const isMysql = this.schema.dialect === 'mysql';
    const state = new Map<number, Clause>();
    const between = new Map<number, number>();
    /** The last SELECT, INSERT, UPDATE or DELETE of a level. */
    const verbs = new Map<number, string>();
    const hasFrom = new Set<number>();
    const hasSet = new Set<number>();
    tokens.forEach((token, i) => {
      const level = token.up;
      const before = state.get(level);
      const verb = verbs.get(level);
      const enter = (clause: Clause): unknown => {
        if (clause === 'from') hasFrom.add(level);
        return state.set(level, clause);
      };
      const isUpsert = this.word(i, 'on') && this.isUpsertWord(i + 1);
      // FROM offset, JOIN returning: the name of a table
      const isItem =
        before === 'from' &&
        (this.word(i - 1, 'from', 'join', 'as') || this.op(i - 1, ',') || this.op(i - 1, '('));
      // FROM posts offset, users: an alias
      const isLimit =
        this.word(i, 'limit', 'offset', 'fetch', 'for') &&
        (level === -1 || verb !== undefined) &&
        !isItem &&
        i + 1 < tokens.length &&
        !this.op(i - 1, ',') &&
        (tokens[i + 1].kind !== 'op' || ['(', '-', '+', '@'].includes(tokens[i + 1].text)) &&
        !this.word(i + 1, 'use', 'force', 'ignore', 'partition');
      if (this.word(i, 'select', 'insert', 'replace', 'delete') && !this.op(i + 1, '(')) {
        verbs.set(level, token.text);
      }
      if (this.word(i, 'between')) between.set(level, (between.get(level) ?? 0) + 1);
      else if (this.word(i, 'and') && (between.get(level) ?? 0) > 0) {
        between.set(level, (between.get(level) as number) - 1);
        this.rangeAnds.add(i);
      } else if (this.word(i, 'select')) {
        hasFrom.delete(level);
        enter('select');
      } else if (this.word(i, 'from')) {
        const isOperator = this.word(i - 1, 'distinct') && this.word(i - 2, 'is', 'not');
        if (!isOperator && !this.isInFunction(i)) {
          if (before !== 'select' && before !== 'set' && !this.word(i - 1, 'delete')) {
            this.doubt ??= () => this.refuse('FROM in an unexpected place');
          }
          enter('from');
        }
      } else if (this.word(i, 'where')) enter('where');
      else if (this.word(i, 'on') && !isUpsert && !this.word(i - 1, 'distinct')) enter('on');
      else if (this.op(i, ',') && before === 'on' && hasFrom.has(level)) enter('from');
      // SELECT STRAIGHT_JOIN id: a modifier
      else if (this.word(i, 'join') || (before === 'on' && this.word(i, 'straight_join'))) {
        enter('from');
      } else if (this.word(i, 'group') && this.word(i + 1, 'by')) enter('group');
      else if (this.word(i, 'order') && this.word(i + 1, 'by')) enter('order');
      else if (this.word(i, 'having')) enter('having');
      else if (this.word(i, 'returning')) {
        // Only MySQL can have a table with this alias.
        const isClause = isMysql ? verb === 'insert' || verb === 'replace' : verb !== 'select';
        if (isClause && !isItem) {
          enter('returning');
          this.addClauseWord(i);
        }
      } else if (this.word(i, 'set')) {
        const isAfterUpdate = this.word(i - 1, 'update');
        const isClause =
          isAfterUpdate || (verb !== 'select' && verb !== 'delete' && !hasSet.has(level));
        if (isClause && !isItem) {
          enter('set');
          hasSet.add(level);
          this.addClauseWord(i);
        }
      } else if (this.word(i, 'update')) {
        if (this.word(i - 1, 'key') && this.word(i - 2, 'duplicate')) enter('set');
        else if (!this.isOtherUse(i)) {
          verbs.set(level, 'update');
          enter('from');
        }
      } else if (this.word(i, 'into')) enter('into');
      else if (this.word(i, 'values') && before === 'into') {
        enter('values');
        this.addClauseWord(i);
      } else if (this.word(i, 'conflict') && this.word(i - 1, 'on') && this.isUpsertWord(i)) {
        enter('conflict');
      } else if (isLimit) {
        enter('tail');
        this.addClauseWord(i);
      }
      // FROM (users), FROM (a, users): tables in brackets
      const isTableList =
        this.op(i, '(') &&
        state.get(level) === 'from' &&
        (this.word(i - 1, ...BEFORE_TABLE_LIST) || this.op(i - 1, ',') || this.op(i - 1, '('));
      if (isTableList && !this.isColumnList(i)) {
        state.set(i, 'from');
        hasFrom.add(i);
      }
      clauses.push(state.get(level) ?? (level >= 0 ? 'expression' : 'none'));
    });
  }

  /** CONFLICT or DUPLICATE after ON, and not an alias: ON conflict.id = 1 */
  private isUpsertWord(i: number): boolean {
    return (
      this.word(i, 'conflict', 'duplicate') &&
      (this.op(i + 1, '(') || this.word(i + 1, 'do', 'on', 'key'))
    );
  }

  /** EXTRACT(year FROM born): not the FROM of a query. */
  private isInFunction(i: number): boolean {
    const { up } = this.tokens[i];
    return (
      up > 0 &&
      this.word(up - 1, 'extract', 'substring', 'substr', 'mid', 'trim', 'overlay') &&
      !this.word(up + 1, 'select', 'with', 'delete', 'insert', 'update')
    );
  }

  private addSource(i: number, meaning: GuardedTable | 'ordinary' | 'derived'): void {
    this.sourceTokens.add(i);
    const name = this.tokens[i].text.toLowerCase();
    const meanings = this.sources.get(name) ?? new Set();
    meanings.add(meaning);
    this.sources.set(name, meanings);
  }

  /** Tables and their aliases, everywhere in the statement. */
  private findSources(): void {
    const { tokens, clauses } = this;
    tokens.forEach((_, i) => {
      const clause = clauses[i];
      if (clause === 'from' || clause === 'into') {
        if (this.op(i, '(') && clause === 'from' && !this.word(i + 1, 'select')) {
          const isList = this.word(i - 1, 'on', 'index', 'key') || this.isName(i - 1);
          if (!isList) this.refuse('brackets around a join');
        }
        // Also a table with the name of a keyword that needs no quotes: "first".
        if ((this.isName(i) || this.tableAt(i)) && this.startsSource(i)) {
          this.sourceTokens.add(i);
          if (this.op(i + 1, '.')) return;
          this.sourceCount++;
          const meaning = this.tableAt(i) ?? 'ordinary';
          const alias = this.word(i + 1, 'as') ? i + 2 : i + 1;
          // PostgreSQL: users u(id, mail) gives the columns other names.
          const isRenamed = clause === 'from' && this.op(alias + 1, '(');
          if (this.isName(alias) && isRenamed && !this.word(alias, 'partition')) {
            this.refuse('a table with a list of column names');
          }
          if (this.isName(alias)) this.addSource(alias, meaning);
          else this.addSource(i, meaning);
        }
      }
      // (SELECT ...) alias
      const from = tokens[i].pair;
      if (this.op(i, ')') && clauses[from] === 'from' && this.word(from + 1, 'select')) {
        const alias = this.word(i + 1, 'as') ? i + 2 : i + 1;
        if (this.isName(alias)) {
          this.sourceCount++;
          this.addSource(alias, 'derived');
          if (this.op(alias + 1, '(')) this.refuse('a subquery with a list of column names');
        }
      }
    });
    // An encrypted table in a place that is not understood. MariaDB for example
    // reads "FROM . users" as "FROM users".
    tokens.forEach((_, i) => {
      if (!this.sourceTokens.has(i) && this.isTablePlace(i) && this.tableAt(i)) {
        this.refuse('its name in an unexpected place');
      }
    });
    for (const [name, meanings] of this.sources) {
      if (meanings.size > 1 && [...meanings].some((meaning) => meaning !== 'ordinary')) {
        this.refuse(`the alias "${name}" for two different tables`);
      }
    }
  }

  private startsSource(i: number): boolean {
    return (
      this.word(i - 1, 'from', 'join', 'update', 'into', 'only', 'delete', 'lateral') ||
      this.op(i - 1, ',') ||
      (this.op(i - 1, '(') && this.clauses[i] === 'from') ||
      (this.op(i - 1, '.') && this.sourceTokens.has(i - 2))
    );
  }

  // --- Writing -------------------------------------------------------------------

  /** Whether the tokens from..to (without `to`) are a value that may be written to a column. */
  private isWritable(column: EncryptedColumn, from: number, to: number): boolean {
    // PostgreSQL: $1::text
    const isCast =
      to - from === 3 && this.op(from + 1, '::') && this.word(from + 2, 'text', 'varchar');
    if (to - from !== 1 && !isCast) return false;
    if (this.word(from, 'null', 'default')) {
      if (this.isIgnoring() && column.required) this.refuseIgnore(column);
      return true;
    }
    if (this.tokens[from].kind !== 'param') return false;
    this.writes.set(from, column);
    this.result.uses.add(column);
    return true;
  }

  /** MySQL: INSERT IGNORE and UPDATE IGNORE store '' in a NOT NULL column that gets no value. */
  private isIgnoring(): boolean {
    return (
      this.schema.dialect === 'mysql' &&
      this.word(0, 'insert', 'update') &&
      [1, 2].some((i) => this.word(i, 'ignore'))
    );
  }

  private refuseIgnore(column: EncryptedColumn): never {
    this.refuseColumn(
      column,
      'it needs a value in a statement with IGNORE: MySQL and MariaDB would store an empty text, ' +
        'which cannot be decrypted. Give it a value, or make it "nullable: true"',
    );
  }

  private refuseWrite(column: EncryptedColumn): never {
    this.refuseColumn(
      column,
      'only a value from save(), insert(), update() or a query builder can be written to it, not an ' +
        'expression or text in the SQL',
    );
  }

  /** INSERT INTO table (columns) VALUES (...), (...) */
  private checkInsert(): void {
    if (!this.word(0, 'insert', 'replace')) return;
    let i = this.into + 1;
    while (this.op(i + 1, '.')) i += 2;
    const table = this.tableAt(i);
    if (!table) return;
    i++;
    if (this.word(i, 'as')) i += 2;
    else if (this.isName(i)) i++;
    if (this.word(i, 'default', 'set')) return;
    if (!this.op(i, '(')) this.refuse('INSERT without a list of columns');
    const columns: (EncryptedColumn | undefined)[] = [];
    for (let at = i + 1; at < this.tokens[i].pair; at++) {
      if ((at - i) % 2 === 0 && this.op(at, ',')) continue;
      // SQLite also accepts a text as the name of a column.
      const isColumn = (at - i) % 2 === 1 && ['name', 'word'].includes(this.tokens[at].kind);
      if (!isColumn) this.refuse('INSERT with something else than names in its list of columns');
      const name = [...table.columns.keys()].find((column) => this.means(at, column));
      columns.push(name === undefined ? undefined : table.columns.get(name));
      this.done.add(at);
    }
    if (this.isIgnoring()) {
      for (const column of table.columns.values()) {
        if (column.required && !columns.includes(column)) this.refuseIgnore(column);
      }
    }
    i = this.tokens[i].pair + 1;
    if (!this.word(i, 'values')) {
      const column = columns.find((found) => found !== undefined);
      if (column) this.refuseWrite(column);
      return;
    }
    // MySQL: VALUES ROW(?, ?)
    if (!this.op(i + 1, '(')) this.refuse('INSERT with something else than VALUES (...)');
    for (i++; this.op(i, '(');) {
      const close = this.tokens[i].pair;
      let place = 0;
      let start = i + 1;
      for (let at = start; at <= close; at++) {
        const ends = at === close || (this.op(at, ',') && this.tokens[at].up === i);
        if (!ends) continue;
        const column = columns[place++];
        if (column && !this.isWritable(column, start, at)) this.refuseWrite(column);
        start = at + 1;
      }
      if (!this.op(close + 1, ',')) break;
      i = close + 2;
    }
    // IGNORE is one as well: the row that exists already is found by its hash.
    const isUpsert =
      this.isIgnoring() ||
      this.tokens.some((_, at) => this.word(at, 'conflict', 'duplicate', 'replace'));
    if (isUpsert) {
      for (const column of table.columns.values()) {
        if (column.spec.searchable) this.result.upserts.add(column);
      }
    }
  }

  // --- Every mention of an encrypted column ----------------------------------------

  /** A condition can start at token i. */
  private startsCondition(i: number): boolean {
    const isStart = (at: number): boolean =>
      this.word(at, 'where', 'and', 'or', 'not', 'on', 'having', 'when') && !this.rangeAnds.has(at);
    if (isStart(i - 1)) return true;
    if (!this.op(i - 1, '(')) return false;
    return isStart(i - 2) || (this.op(i - 2, '(') && this.startsCondition(i - 1));
  }

  /** A condition can end before token i. */
  private endsCondition(i: number): boolean {
    return (
      i >= this.tokens.length ||
      this.op(i, ')') ||
      (this.word(
        i,
        ...['and', 'or', 'order', 'group', 'limit', 'offset', 'for', 'left', 'right', 'inner'],
        ...['full', 'cross', 'join', 'returning', 'having', 'then', 'where', 'fetch', 'lock'],
      ) &&
        !this.rangeAnds.has(i))
    );
  }

  /** The encrypted column that token i names, or undefined if it is something else. */
  private columnAt(i: number): EncryptedColumn | undefined {
    if (this.tokens[i].kind !== 'name' && this.tokens[i].kind !== 'word') return undefined;
    if (this.done.has(i) || this.sourceTokens.has(i) || this.op(i + 1, '.')) return undefined;
    if (this.word(i - 1, 'as') || this.isGrammar(i)) return undefined;
    const candidates = this.schema.tables.flatMap((table) =>
      [...table.columns]
        .filter(([name]) => this.means(i, name))
        .map(([, column]) => ({ table, column })),
    );
    if (candidates.length === 0) return undefined;
    let possible = candidates;
    if (this.op(i - 1, '.')) {
      const owner = this.tokens[i - 2];
      const meanings = this.sources.get(owner?.text.toLowerCase());
      if (meanings) {
        possible = candidates.filter(({ table }) => meanings.has(table));
        if (possible.length === 0 && !meanings.has('derived')) return undefined;
        if (meanings.has('derived')) this.refuse('an encrypted column read through a subquery');
      } else if (!this.isExcluded(i - 2) && !this.tableAt(i - 2)) {
        this.refuse(
          `"${owner?.text}.${this.tokens[i].text}", which is not a table of the statement`,
        );
      } else if (this.isExcluded(i - 2)) {
        // The table of the INSERT, and not another one with a column of this name.
        let at = this.into + 1;
        while (this.op(at + 1, '.')) at += 2;
        const table = this.tableAt(at);
        possible = candidates.filter((candidate) => candidate.table === table);
        if (possible.length === 0) return undefined;
      } else if (this.tableAt(i - 2)) {
        const table = this.tableAt(i - 2);
        possible = candidates.filter((candidate) => candidate.table === table);
        if (possible.length === 0) return undefined;
      }
    } else {
      possible = candidates.filter(({ table }) =>
        [...this.sources.values()].some((meanings) => meanings.has(table)),
      );
      if (possible.length === 0) return undefined;
      // Which table a bare name belongs to depends on columns that the guard does not know.
      if (this.sourceCount > 1) {
        this.refuse(`"${this.tokens[i].text}" without the name of its table in front`);
      }
    }
    if (possible.length > 1) {
      this.refuse(`"${this.tokens[i].text}", which more than one table has`);
    }
    return possible[0].column;
  }

  /** EXCLUDED.email: the new value in ON CONFLICT ... DO UPDATE. */
  private isExcluded(i: number): boolean {
    return this.means(i, 'excluded') && this.tokens.some((_, at) => this.word(at, 'conflict'));
  }

  private checkColumn(i: number): void {
    const column = this.columnAt(i);
    if (!column) return;
    const { tokens } = this;
    // The first token of "schema"."table"."column"
    let first = i;
    while (this.op(first - 1, '.')) first -= 2;
    const clause = this.clauses[i];

    if (clause === 'select' && this.isSelectItem(first, i)) return;
    if (
      this.op(i + 1, ')') &&
      this.op(first - 1, '(') &&
      tokens[first - 2]?.text.toLowerCase() === 'count'
    ) {
      return; // counts the rows where it is not null
    }
    if (tokens[i].up > 0 && this.word(tokens[i].up - 1, 'conflict') && first === i) {
      if (!column.hashColumn) this.refuseColumn(column, SEARCH_FIRST);
      const { start, end } = tokens[i];
      this.searches.push({ kind: 'target', start, end, column });
      return;
    }
    if (clause === 'returning') {
      this.refuseColumn(column, 'RETURNING gives its stored text');
    }
    if (clause === 'set' && tokens[i].up === -1 && this.op(i + 1, '=')) {
      if (this.word(first - 1, 'set', 'update') || this.op(first - 1, ',')) {
        this.checkAssignment(column, i);
        return;
      }
    }
    if (this.startsCondition(first) && this.checkCondition(column, first, i)) return;
    if (this.checkReversed(column, first, i)) return;
    this.refuseColumn(column, this.explain(first, i));
  }

  /**
   * The hash column in a condition, as in a query that this guard wrote and
   * the application runs later. Remembers the parameters next to it: a readable
   * value there would go to the database, and find nothing.
   */
  private checkHashColumn(i: number): void {
    const column = this.hashColumnAt(i);
    if (!column) return;
    const { tokens } = this;
    let first = i;
    while (this.op(first - 1, '.')) first -= 2;
    const { up } = tokens[i];
    const isConflict = up >= 0 && this.word(up - 1, 'conflict');
    if (this.clauses[i] === 'select' && this.clauses.slice(0, i).includes('from')) {
      // The query around it could compare it with a readable value, under any name.
      this.refuseColumn(column, 'its hash cannot be selected in a subquery');
    }
    if (isConflict || ['select', 'order', 'group', 'returning'].includes(this.clauses[i])) return;
    const isReversed = this.isEquality(tokens[first - 1]) && this.startsCondition(first - 2);
    const isCompared =
      this.startsCondition(first) &&
      (this.isEquality(tokens[i + 1]) || this.word(i + 1, 'in', 'not', 'is'));
    if (!isReversed && !isCompared) {
      this.refuseColumn(column, 'its hash can only be compared by =, <> or IN');
    }
    if (tokens[first - 2]?.kind === 'param') this.hashes.set(first - 2, column);
    for (let at = i + 1; at < tokens.length; at++) {
      const end = this.op(at, '(') ? tokens[at].pair : at;
      if (end === at && this.endsCondition(at)) return;
      for (; at <= end; at++) if (tokens[at].kind === 'param') this.hashes.set(at, column);
      at = end;
    }
  }

  private hashColumnAt(i: number): EncryptedColumn | undefined {
    if (this.op(i + 1, '.') || this.sourceTokens.has(i)) return undefined;
    const owner = this.op(i - 1, '.') ? this.tokens[i - 2].text.toLowerCase() : undefined;
    for (const [alias, meanings] of this.sources) {
      if (owner !== undefined && alias !== owner) continue;
      for (const table of meanings) {
        if (typeof table === 'string') continue;
        for (const column of table.columns.values()) {
          if (column.hashColumn && this.means(i, column.hashColumn)) return column;
        }
      }
    }
    return undefined;
  }

  /** SET email = ? */
  private checkAssignment(column: EncryptedColumn, i: number): void {
    const { tokens } = this;
    let end = i + 2;
    while (
      end < tokens.length &&
      !(
        tokens[end].up === -1 &&
        (this.op(end, ',') || this.word(end, 'where', 'returning', 'from', 'order', 'limit'))
      )
    ) {
      end++;
    }
    const from = i + 2;
    if (this.isWritable(column, from, end)) return;
    // The value of the row that could not be inserted, already encrypted for this column:
    // EXCLUDED.email, or VALUES(email) in MySQL
    if (end - from === 3 && this.isExcluded(from) && this.means(from + 2, column.name)) {
      this.done.add(from + 2);
      return;
    }
    if (
      end - from === 4 &&
      this.word(from, 'values') &&
      this.means(from + 2, column.name) &&
      tokens.some((_, at) => this.word(at, 'duplicate'))
    ) {
      this.done.add(from + 2);
      return;
    }
    this.refuseWrite(column);
  }

  private isEquality(token: Token | undefined): boolean {
    const isSign = token?.kind === 'op' && ['=', '==', '<>', '!='].includes(token.text);
    return isSign && (token.text !== '==' || this.schema.dialect === 'sqlite');
  }

  /** `col = ?`, `col IN (?, ?)`, `col IS NULL`. The column ends at token i. */
  private checkCondition(column: EncryptedColumn, first: number, i: number): boolean {
    const { tokens } = this;
    if (this.word(i + 1, 'is')) {
      const at = this.word(i + 2, 'not') ? i + 3 : i + 2;
      return this.word(at, 'null') && this.endsCondition(at + 1);
    }
    const next = tokens[i + 1];
    if (this.isEquality(next)) {
      const operator = next.text === '=' || next.text === '==' ? '=' : '<>';
      if (tokens[i + 2]?.kind === 'param' && this.endsCondition(i + 3)) {
        this.addSearch(column, first, i, i + 2, operator, [i + 2]);
        return true;
      }
      const isAny =
        operator === '=' &&
        this.schema.dialect === 'postgres' &&
        this.word(i + 2, 'any') &&
        this.op(i + 3, '(') &&
        tokens[i + 4]?.kind === 'param' &&
        tokens[i + 3].pair === i + 5;
      if (isAny && this.endsCondition(i + 6)) {
        this.addSearch(column, first, i, i + 5, 'ANY', [i + 4]);
        return true;
      }
      return false;
    }
    const not = this.word(i + 1, 'not') ? 1 : 0;
    const open = i + 2 + not;
    if (this.word(open - 1, 'in') && this.op(open, '(')) {
      const close = tokens[open].pair;
      const params: number[] = [];
      for (let at = open + 1; at < close; at++) {
        const isParam = (at - open) % 2 === 1;
        if (isParam ? tokens[at].kind !== 'param' : !this.op(at, ',')) return false;
        if (isParam) params.push(at);
      }
      if (tokens[close - 1].kind !== 'param' || !this.endsCondition(close + 1)) return false;
      this.addSearch(column, first, i, close, not ? 'NOT IN' : 'IN', params);
      return true;
    }
    return false;
  }

  /** `? = col` */
  private checkReversed(column: EncryptedColumn, first: number, i: number): boolean {
    const sign = this.tokens[first - 1];
    if (!this.isEquality(sign)) return false;
    const param = first - 2;
    if (this.tokens[param]?.kind !== 'param') return false;
    if (!this.startsCondition(param) || !this.endsCondition(i + 1)) return false;
    const operator = sign.text === '=' || sign.text === '==' ? '=' : '<>';
    this.addSearch(column, first, i, i, operator, [param], param);
    return true;
  }

  private addSearch(
    column: EncryptedColumn,
    first: number,
    i: number,
    last: number,
    operator: Search['operator'],
    params: number[],
    from = first,
  ): void {
    if (!column.hashColumn) this.refuseColumn(column, SEARCH_FIRST);
    this.searches.push({
      kind: 'search',
      start: this.tokens[from].start,
      end: this.tokens[last].end,
      prefix: this.sql.slice(this.tokens[first].start, this.tokens[i].start),
      column,
      operator,
      params: params.map((at) => this.tokens[at].index),
    });
  }

  /** What to do instead, for the usual mistakes. Never quotes the statement: it can contain values. */
  private explain(first: number, i: number): string {
    const at = this.word(i + 1, 'not') ? i + 2 : i + 1;
    const next = this.tokens[at];
    if (this.word(at, 'like', 'ilike', 'regexp', 'rlike', 'similar', 'glob', 'match')) {
      return 'patterns such as Like cannot work on it. Only the exact value can be found';
    }
    if (
      this.word(at, 'between') ||
      (next?.kind === 'op' && ['<', '>', '<=', '>='].includes(next.text))
    ) {
      return 'ranges such as MoreThan or Between cannot work on it. Only the exact value can be found';
    }
    if (this.word(first - 1, 'distinct')) {
      return 'DISTINCT does not work: equal values are stored differently';
    }
    if (next?.kind === 'op' && this.tokens[at + 1]?.kind === 'number') {
      return (
        'it must be compared with a parameter, not with a number in the SQL. On SQLite, TypeORM ' +
        'writes numbers into the SQL: use where({ property: value }) instead of a text'
      );
    }
    if (next?.kind === 'op' && this.tokens[at + 1]?.kind === 'string') {
      return 'it must be compared with a parameter (":email"), not with a text in the SQL';
    }
    const clause = this.clauses[i];
    if (clause === 'order') return 'the database cannot sort by it. Sort in your application';
    if (clause === 'group') return 'the database cannot group by it';
    if (clause === 'select' || clause === 'expression') {
      return (
        'the database cannot calculate with it. It can only be selected, compared with a parameter ' +
        '(=, <>, IN), or checked for NULL'
      );
    }
    if (this.word(i + 1, 'is') && this.tokens.some((_, n) => this.word(n, 'excluded'))) {
      return '"skipUpdateIfNoValuesChanged" is not possible: the stored text always changes';
    }
    if (this.isName(first - 2) || this.isName(at + 1)) {
      return 'it can only be compared with a parameter, not with another column or a function';
    }
    return 'it can only be compared with a parameter by =, <> or IN, or checked for NULL';
  }

  // --- Encrypted values that are read ---------------------------------------------

  /** `col`, `col AS name` in a select list. */
  private isSelectItem(first: number, i: number): boolean {
    const { tokens } = this;
    if (!this.word(first - 1, 'select') && !this.op(first - 1, ',')) return false;
    let end = i + 1;
    let name = -1;
    if (this.word(end, 'as')) {
      name = end + 1;
      end += 2;
    } else if (this.isName(end)) {
      name = end++;
    }
    if (name >= 0 && !this.isName(name)) return false;
    if (!this.op(end, ',') && !this.word(end, 'from')) return false;
    // Only the outermost list, or a subquery in FROM. In "id IN (SELECT email ...)" it is compared.
    const bracket = tokens[i].up;
    if (bracket >= 0 ? this.clauses[bracket] !== 'from' : this.word(0, 'insert', 'replace')) {
      return false;
    }
    this.carriers.add(tokens[name >= 0 ? name : i].text.toLowerCase());
    if (name >= 0) this.carrierTokens.add(name);
    return true;
  }

  /** Nothing may use an encrypted value under another name, as a whole row, or by its position. */
  private checkCarriers(): void {
    const { tokens, clauses } = this;
    const isStar = (i: number): boolean =>
      this.op(i, '*') &&
      clauses[i] === 'select' &&
      (this.op(i - 1, '.') || this.word(i - 1, 'select') || this.op(i - 1, ','));
    const reads = this.carriers.size > 0 || tokens.some((_, i) => isStar(i));
    tokens.forEach((token, i) => {
      if (this.op(i, '*')) {
        if (clauses[i] === 'returning') this.refuse('RETURNING *: name the columns');
        if (this.op(i - 1, '.') && clauses[i] !== 'select') this.refuse('a whole row as a value');
        if (isStar(i) && token.up >= 0) this.refuse('* in a subquery: name the columns');
      }
      if (this.isName(i) && !this.sourceTokens.has(i) && !this.carrierTokens.has(i)) {
        const name = token.text.toLowerCase();
        const isAlone =
          !this.op(i + 1, '.') && !this.op(i + 1, '(') && !this.word(i - 1, 'as', 'duplicate'); // ON DUPLICATE KEY, and a table "key"
        if (this.carriers.has(name) && !this.isJudged(i)) {
          this.refuse(`"${token.text}", which stands for an encrypted value`);
        }
        // SELECT u FROM users u: PostgreSQL gives the whole row
        if (isAlone && !this.op(i - 1, '.') && !this.done.has(i)) {
          const isLock = this.word(i - 1, 'of') || (this.op(i - 1, ',') && clauses[i] === 'tail');
          const meanings = this.sources.get(name);
          // UPDATE token SET token = ...: where the table can be meant, its column
          // is seen as well, and then the database takes the column.
          const isColumn = [...(meanings ?? [])].every(
            (table) =>
              typeof table !== 'string' &&
              [...(table.names ?? [])].some((column) => this.means(i, column)),
          );
          const isRow = [...(meanings ?? [])].some((meaning) => meaning !== 'ordinary');
          if (isRow && !isLock && !isColumn) {
            this.refuse(`"${token.text}" as a value: it is a whole row`);
          }
        }
      }
      if (this.word(i, 'distinct') && clauses[i] === 'select') this.checkDistinct(i);
      if (reads && this.isSorting(i)) this.checkSorting(i);
    });
  }

  /** The column itself, which checkColumn() has judged, or a column of an ordinary table. */
  private isJudged(i: number): boolean {
    if (this.done.has(i) || this.columnAt(i) !== undefined) return true;
    if (!this.op(i - 1, '.')) return false;
    const meanings = this.sources.get(this.tokens[i - 2].text.toLowerCase());
    return meanings !== undefined && !meanings.has('derived');
  }

  /** Two rows with the same encrypted value are never equal. */
  private checkDistinct(i: number): void {
    const level = this.tokens[i].up;
    let end = level >= 0 ? this.tokens[level].pair : this.tokens.length;
    // PostgreSQL: DISTINCT ON (city) compares only what is in the brackets.
    if (this.word(i + 1, 'on') && this.op(i + 2, '(')) end = this.tokens[i + 2].pair;
    for (let at = i + 1; at < end; at++) {
      if (this.tokens[at].up === level && this.word(at, 'from')) return;
      if (this.op(at, '*') || this.columnAt(at)) {
        this.refuse('DISTINCT: rows with the same encrypted value are different for the database');
      }
    }
  }

  private isSorting(i: number): boolean {
    for (let at = i; at >= 0; at = this.tokens[at].up) {
      if (this.clauses[at] === 'order' || this.clauses[at] === 'group') return true;
    }
    return false;
  }

  /** ORDER BY 2, (2), +2 DESC. Not: COALESCE(name, '-') */
  private isAlone(i: number): boolean {
    let top = i;
    while (!['order', 'group'].includes(this.clauses[top])) top = this.tokens[top].up;
    const { up } = this.tokens[top];
    const isEnd = (at: number): boolean =>
      at >= this.tokens.length ||
      this.tokens[at].up < up ||
      (this.tokens[at].up === up && (this.op(at, ',') || this.clauses[at] !== this.clauses[top]));
    let start = top;
    while (start > 0 && !isEnd(start - 1) && !this.word(start - 1, 'by')) start--;
    for (let at = start; !isEnd(at); at++) {
      const { kind } = this.tokens[at];
      const isDirection = this.word(at, 'asc', 'desc', 'nulls', 'first', 'last', 'collate');
      if ((kind === 'name' || kind === 'word') && !isDirection) return false;
    }
    return true;
  }

  /** ORDER BY 2 can mean an encrypted column of the select list. */
  private checkSorting(i: number): void {
    const { kind } = this.tokens[i];
    if ((kind === 'number' || kind === 'string' || kind === 'param') && this.isAlone(i)) {
      this.refuse('a position or value in ORDER BY or GROUP BY: write the name of the column');
    }
  }

  // --- Parameters that are used alone ---------------------------------------------------

  /**
   * `? IS NULL`, `? = ''`, `LENGTH(?) > 1`: a condition or selected value without
   * any column. If the parameter is also searched for in an encrypted column, its
   * readable value would go to the database only for this. Next to an ordinary
   * column it is meant: `name = :q OR email = :q`.
   */
  private isAloneInCondition(i: number): boolean {
    const { tokens } = this;
    const known = this.alone[i];
    if (known !== undefined) return known;
    const level = tokens[i].up;
    const first = level + 1;
    const last = level >= 0 ? tokens[level].pair : tokens.length;
    // In a select list every comma ends a value. In COALESCE(?, name) it does not.
    const isList = this.word(first, 'select');
    // MySQL: "||" is OR, and "&&" is AND.
    const isMysqlEnd = (n: number): boolean =>
      this.schema.dialect === 'mysql' &&
      (this.op(n, '||') || this.op(n, '&&') || this.word(n, 'xor'));
    const isEnd = (n: number): boolean =>
      tokens[n].up === level &&
      ((this.word(n, ...CONDITION_ENDS) && !this.rangeAnds.has(n)) ||
        (isList && this.op(n, ',')) ||
        isMysqlEnd(n));
    let start = i;
    while (start > first && !isEnd(start - 1)) start--;
    let end = i + 1;
    while (end < last && !isEnd(end)) end++;
    let isAlone = true;
    for (let n = start; n < end && isAlone; n++) isAlone = !this.isColumnName(n);
    // (?) = name: the brackets are only a part of the condition.
    const isPart = level >= 0 && start === first && end === last;
    if (isAlone && isPart) isAlone = this.isAloneInCondition(level);
    // For its other parameters too: a list can have thousands of them.
    for (let n = start; n < end; n++) if (tokens[n].up === level) this.alone[n] = isAlone;
    return isAlone;
  }

  /** A name that is not a function, a type or a word of SQL. */
  private isColumnName(i: number): boolean {
    const { kind, text } = this.tokens[i];
    if (kind !== 'name' && kind !== 'word') return false;
    if (this.op(i + 1, '(') || this.op(i - 1, '::') || this.word(i - 1, 'as', 'collate')) {
      return false;
    }
    return kind === 'name' || !(this.isKeyword(i) || this.isGrammar(i) || CONSTANTS.has(text));
  }

  // --- Result ------------------------------------------------------------------------

  private collect(): void {
    const { searches, result, tokens } = this;
    const isInside = ({ start, end }: Token): boolean =>
      searches.some((search) => start >= search.start && end <= search.end);
    const params: Param[] = [];
    const searched = new Set(searches.flatMap((one) => (one.kind === 'search' ? one.params : [])));
    result.alone = new Set();
    tokens.forEach((token, i) => {
      if (token.kind !== 'param' || isInside(token)) return;
      const { start, end, index } = token;
      const column = this.writes.get(i);
      params.push({ kind: 'param', start, end, index, column, hashOf: this.hashes.get(i) });
      if (searched.size === 0 || !this.isAloneInCondition(i)) return;
      // PostgreSQL: $1 IS NULL OR email = $1
      if (searched.has(index)) refuseAlone();
      result.alone?.add(index);
    });
    for (const search of searches) {
      result.uses.add(search.column);
      if (search.kind === 'target') result.upserts.add(search.column);
    }
    // Not push(...params): a bulk insert has more of them than a call can have arguments.
    result.parts = [...searches, ...params].sort((a, b) => a.start - b.start);
  }
}

/** `:name`: the parameter, if it is known. */
export function refuseAlone(name?: string): never {
  throw new UnsupportedQueryError(
    `${name === undefined ? 'A parameter' : `The parameter ":${name}"`} is searched for in an ` +
      'encrypted column and also used alone, as in ":email IS NULL OR u.email = :email". The ' +
      'database would get it readable. Decide in your code instead: if (email) ' +
      "query.andWhere('u.email = :email', { email }).",
  );
}

/** What a hash column contains. */
const HASH = /^tfe1[.][0-9a-f]{32}[.]$/;

const SEARCH_FIRST =
  'it cannot be searched as it is defined. Add "searchable: true" (or "unique: true") to its options';

/** Words that are never a name when they are not quoted, in the places the guard looks at. */
const KEYWORDS =
  'select from where and or not on having when then else end case as in is null default distinct all any some exists between like ilike group order by limit offset fetch for update set insert into values delete returning join left right inner outer full cross natural using union intersect except with recursive lateral conflict do nothing duplicate asc desc nulls first last only table explain replace merge ignore share skip locked nowait of straight_join force use'.split(
    ' ',
  );

/** Not quoted, these are never the name of a table: every supported database reserves them. */
const NEVER_A_TABLE = new Set(
  'select from into where on join as table order group and or not null in union having create'.split(
    ' ',
  ),
);
/** Not quoted, these are never the name of a column either. */
const RESERVED = new Set([...NEVER_A_TABLE, 'null', 'default', 'distinct', 'case']);
const LOCKS = [
  ['for', 'no', 'key', 'update', 'of'],
  ['for', 'no', 'key', 'update'],
  ['for', 'key', 'share', 'of'],
  ['for', 'key', 'share'],
  ['for', 'update', 'of'],
  ['for', 'share', 'of'],
  ['lock', 'in', 'share', 'mode'],
];
const RESERVED_VALUES = new Set(['null', 'default', 'true', 'false', 'end']);
/** MySQL: SELECT HIGH_PRIORITY name. What follows is the first value. */
const SELECT_MODIFIERS = new Set([
  ...['distinctrow', 'high_priority', 'straight_join', 'sql_small_result', 'sql_big_result'],
  ...['sql_buffer_result', 'sql_cache', 'sql_no_cache', 'sql_calc_found_rows'],
]);
/** Operators that can stand directly after a keyword: THEN -1, IN (, ORDER BY id DESC, or END). */
const AFTER_A_KEYWORD = new Set(['(', ')', ',', ';', '-', '+', '~', '!', '@', '*', '.', '::']);
/** Words that can follow a value directly, and that some database accepts as a name. */
const OPERATOR_WORDS = new Set([...KEYWORDS, 'collate', 'escape', 'true', 'false']);
/** After these words comes a value, which can be a column. */
const BEFORE_A_VALUE = new Set([
  ...['select', 'distinct', 'all', 'where', 'and', 'or', 'not', 'on', 'having', 'when', 'then'],
  ...['else', 'case', 'set', 'returning', 'like', 'ilike', 'between', 'by', 'limit', 'offset'],
]);
/** Where one condition, or one part of CASE, ends and another one starts. */
const CONDITION_ENDS = [
  ...['and', 'or', 'not', 'where', 'on', 'having', 'when', 'then', 'else', 'end', 'case', 'select'],
  ...['from', 'by', 'order', 'group', 'limit', 'join', 'left', 'right', 'inner', 'cross', 'full'],
];
const CONSTANTS = new Set(['true', 'false', 'unknown', 'binary', 'interval', 'escape']);
/** What follows one of these is a table, in any clause. Also words between UPDATE and its table. */
const BEFORE_A_TABLE = new Set(
  (
    'from join using into update insert replace table tables only truncate copy merge handler in lateral rollback ' +
    'straight_join oj ignore low_priority high_priority quick delayed abort fail'
  ).split(' '),
);
const BEFORE_TABLE_LIST = 'from join only update using straight_join oj ignore low_priority'.split(
  ' ',
);
/** Words that SQL uses, but that can also be the name of a table without quotes. */
const OFTEN_A_KEYWORD = new Set([
  ...KEYWORDS,
  ...(
    'type name count sum min max avg view index key primary column constraint check references ' +
    'foreign add drop alter temporary temp if comment trigger function procedure status start ' +
    'begin commit rollback level read write tables columns database schema session user role data ' +
    'date time timestamp text value values generated always stored autoincrement auto_increment ' +
    'engine collate character cascade restrict no action to rename query plan'
  ).split(' '),
]);

/** Their tables are never entities. */
const SYSTEM_SCHEMAS = new Set([
  ...['information_schema', 'pg_catalog', 'performance_schema', 'mysql', 'sys'],
]);

const holdsSealed = (value: unknown): boolean =>
  SealedValue.is(value) || (Array.isArray(value) && value.some(holdsSealed));

const isHash = (value: unknown): boolean =>
  value === null || (typeof value === 'string' && HASH.test(value));

/** Puts the values into a statement. Returns the same objects if there is nothing to change. */
export function applyPlan(
  sql: string,
  params: unknown[] | undefined,
  plan: Plan,
  dialect: Dialect,
): [string, unknown[] | undefined] {
  if (plan.parts.length === 0 && (!plan.guarded || !params || Object.keys(params).length === 0)) {
    if (params !== undefined && holdsSealed(Object.values(params))) misplaced();
    return [sql, params];
  }
  if (!Array.isArray(params)) {
    throw new UnsupportedQueryError(
      'A statement on a table with encrypted columns needs its parameters as a list.',
    );
  }
  // The database would refuse a value too many or too few, so the guard must not
  // hide it. It also stops "?" inside a text: mysql2 fills that in as well, and
  // every later value would be one place further.
  const places = new Set(
    plan.parts.flatMap((part) =>
      part.kind === 'search' ? part.params : part.kind === 'param' ? [part.index] : [],
    ),
  );
  if (places.size !== params.length || [...places].some((index) => index >= params.length)) {
    throw new UnsupportedQueryError(
      `A statement on a table with encrypted columns has ${places.size} parameters and got ` +
        `${params.length} values.`,
    );
  }
  for (const column of plan.upserts) {
    if (column.spec.ring().searchKeyIds.length > 1) {
      throw new UnsupportedQueryError(
        `An upsert is not possible while ${column.context} has two search keys: the same value ` +
          'has two hashes then, and the database can miss that the row exists. Run reencrypt(), ' +
          'then remove the old search key.',
      );
    }
  }
  const out: unknown[] = [];
  const placeholder = (value: unknown): string => {
    out.push(value);
    return dialect === 'postgres' ? `$${out.length}` : '?';
  };
  // PostgreSQL: $1 can be used twice and must keep one type, so it stays one parameter.
  const ordinary = new Map<number, string>();
  let text = '';
  let position = 0;
  for (const part of plan.parts) {
    text += sql.slice(position, part.start);
    position = part.end;
    if (part.kind === 'target') {
      text += quoteName(part.column.hashColumn as string, dialect);
    } else if (part.kind === 'search') {
      text += renderSearch(part, params, placeholder, dialect);
    } else {
      const value = params[part.index];
      if (part.column === undefined) {
        if (part.hashOf && ![value].flat().every(isHash)) {
          throw new UnsupportedQueryError(
            `${part.hashOf.context} is encrypted, so conditions must use it, and not the column with its hash.`,
          );
        }
        if (holdsSealed(value)) misplaced();
        const known = dialect === 'postgres' ? ordinary.get(part.index) : undefined;
        const written = known ?? placeholder(value);
        ordinary.set(part.index, written);
        text += written;
      } else {
        if (plan.ignores && part.column.required && (value === null || value === undefined)) {
          throw new UnsupportedQueryError(
            `${part.column.context} needs a value: with IGNORE, MySQL and MariaDB would store an empty text.`,
          );
        }
        text += placeholder(stored(part.column, value));
      }
    }
  }
  return [text + sql.slice(position), out];
}

function misplaced(): never {
  throw new UnsupportedQueryError(
    'A value of an encrypted column is compared with, or written to, something else in this query. ' +
      '(TypeORM changes the operators you pass: make a new In([...]) or Not(...) for every query.)',
  );
}

/** The text to store, for a value that the transformer sealed for this column. */
function stored(column: EncryptedColumn, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    throw new UnsupportedQueryError(
      `A list cannot be written to ${column.context}. Use "type: 'json'" to encrypt a list.`,
    );
  }
  if (!SealedValue.is(value) || SealedValue.column(value) !== column) {
    throw new UnsupportedQueryError(
      `A readable value would be written to ${column.context}. Use save(), insert(), update() or a ` +
        'query builder, which encrypt it.',
    );
  }
  return column.seal(SealedValue.plain(value));
}

function renderSearch(
  { prefix, column, operator, params }: Search,
  values: unknown[],
  placeholder: (value: unknown) => string,
  dialect: Dialect,
): string {
  const hashes = (value: unknown): unknown[] => {
    if (value === null || value === undefined) return [value];
    if (Array.isArray(value) && operator === 'ANY') return value.flatMap(hashes);
    if (SealedValue.is(value)) {
      if (SealedValue.column(value) !== column) misplaced();
      return column.hashes(SealedValue.plain(value));
    }
    // From a condition written as text: ('u.email = :email', { email })
    return column.hashes(column.encode(value));
  };
  const name = `${prefix}${quoteName(column.hashColumn as string, dialect)}`;
  const found = params.flatMap((index) => hashes(values[index]));
  if (operator === 'ANY') return `${name} = ANY(${placeholder(found)})`;
  const isList = operator === 'IN' || operator === 'NOT IN';
  if (!isList && found.length === 1) return `${name} ${operator} ${placeholder(found[0])}`;
  const not = operator === '<>' || operator === 'NOT IN' ? 'NOT ' : '';
  return `${name} ${not}IN (${found.map(placeholder).join(', ')})`;
}
