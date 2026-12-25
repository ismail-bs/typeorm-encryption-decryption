/**
 * Reads SQL text as a list of tokens.
 *
 * Responsibility: split a statement into words, names, texts, parameters and
 * signs, exactly as PostgreSQL, MySQL/MariaDB and SQLite do, and pair the
 * brackets. Knows nothing about encrypted columns.
 * Depends on: `errors.ts`. Used by: `guard.ts`, `protect.ts`.
 *
 * Why it must be exact: if the guard takes a piece of text for a comment and
 * the database does not (or the other way round), a comparison can hide there.
 * Whatever the three databases read in different ways, or this file does not
 * know, is an error.
 */
import { UnsupportedQueryError } from './errors';

/** The way of writing SQL. MariaDB counts as `mysql`. */
export type Dialect = 'postgres' | 'mysql' | 'sqlite';

/**
 * - `word`: not quoted, in lower case. A keyword or a name.
 * - `name`: a quoted name, as it is.
 */
export interface Token {
  kind: 'word' | 'name' | 'string' | 'number' | 'param' | 'op';
  text: string;
  start: number;
  end: number;
  /** Of a parameter: its place in the list, from 0. */
  index: number;
  /** The opening bracket around this token, or -1. */
  up: number;
  /** Of a bracket: the other one of the pair. */
  pair: number;
}

const refuse = (what: string): never => {
  throw new UnsupportedQueryError(
    `A statement on a table with encrypted columns ${what}, so it cannot be checked.`,
  );
};

// Only these. A no-break space is a letter for PostgreSQL.
const SPACE = /[ \t\n\r\f\v]/;
const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD = /[\w$\u0080-\uffff]*/y;
const NUMBER = /[\w.]*/y;
/** "1e" comes from 1e+5. */
const NUMBER_ALONE = /^(?:0[xob][0-9a-f_]+|[0-9][0-9_]*(?:[.][0-9_]*)?(?:e[0-9_]*)?)$/;
/** A complete number with letters directly after it. */
const GLUED = /^(?:\d+[.]\d*(?:e[+-]?\d+)?|\d+e\d+)[a-z_$]/;
const OPERATOR = /<=>|->>|!~\*|<>|!=|<=|>=|==|\|\||::|:=|->|@>|<@|&&|~\*|!~|~~|[^]/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;

const match = (pattern: RegExp, sql: string, at: number): string => {
  pattern.lastIndex = at;
  return pattern.exec(sql)?.[0] ?? '';
};

/** The one hint that TypeORM writes, for maxExecutionTime(). Others can change sql_mode. */
const HARMLESS_HINT = /\/\*\+\s*MAX_EXECUTION_TIME\(\d+\)\s*\*\//iy;

/**
 * Splits a statement. Throws for what cannot be read with certainty.
 *
 * `onDoubt` gets what can be read, but is dangerous in a statement on a table
 * with encrypted columns. On an ordinary table it is fine, so whoever knows
 * the table decides.
 */
export function tokenize(
  sql: string,
  dialect: Dialect,
  onDoubt: (what: string) => void = refuse,
): Token[] {
  const mysql = dialect === 'mysql';
  const tokens: Token[] = [];
  /** mysql2 fills in "?" everywhere, so a readable value would go to the server's logs. */
  const checkComment = (from: number, to: number): void => {
    if (mysql && sql.slice(from, to).includes('?')) onDoubt('has a "?" in a comment');
  };
  const add = (kind: Token['kind'], text: string, start: number, end: number, index = -1): void => {
    tokens.push({ kind, text, start, end, index, up: -1, pair: -1 });
  };
  /** The end of a quoted piece, and its content. A doubled quote is one quote. */
  const quoted = (at: number, quote: string, backslash: boolean): [number, string] => {
    let text = '';
    for (let i = at + 1; i < sql.length; i++) {
      if (backslash && sql[i] === '\\') {
        text += sql[++i] ?? '';
      } else if (sql[i] !== quote) {
        text += sql[i];
      } else if (sql[i + 1] === quote) {
        text += sql[++i];
      } else {
        return [i + 1, text];
      }
    }
    return refuse('has a text or name without an end');
  };

  let params = 0;
  let isRun = false; // inside /*! ... */ of MySQL
  let escaped = -1; // the last PostgreSQL text with backslashes
  let i = 0;
  while (i < sql.length) {
    const start = i;
    const char = sql[i];
    const next = sql[i + 1] ?? '';
    if (SPACE.test(char)) {
      i++;
    } else if (isRun && char === '*' && next === '/') {
      isRun = false;
      i += 2;
    } else if (
      // In MySQL "--" only starts a comment with a space after it: "1--1" is 2.
      (char === '-' && next === '-' && (!mysql || SPACE.test(sql[i + 2] ?? ' '))) ||
      (mysql && char === '#')
    ) {
      while (i < sql.length && sql[i] !== '\n' && !(dialect === 'postgres' && sql[i] === '\r')) i++;
      checkComment(start, i);
    } else if (char === '/' && next === '*') {
      // MySQL and MariaDB run the content of these: /*! ... */ and /*M! ... */
      if (mysql && /^(![0-9]|M!)/.test(sql.slice(i + 2, i + 4))) {
        // Only in some versions, so nobody here can know what is run.
        refuse('has a comment that is run');
      }
      if (mysql && next === '*' && sql[i + 2] === '!') {
        onDoubt('has a comment that is run');
        isRun = true;
        i += 3;
        continue; // its content is a part of the statement
      }
      if (mysql && sql[i + 2] === '+' && !match(HARMLESS_HINT, sql, i)) {
        onDoubt('has a hint for the optimizer');
      }
      i += 2;
      for (let depth = 1; depth > 0;) {
        if (i >= sql.length) refuse('has a comment without an end');
        if (sql.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else if (dialect === 'postgres' && sql.startsWith('/*', i)) {
          depth++; // only PostgreSQL has comments inside comments
          i += 2;
        } else i++;
      }
      checkComment(start, i);
    } else if (char === "'" || (mysql && char === '"')) {
      const before = tokens.at(-1);
      // PostgreSQL: E'...' has backslashes. MySQL: every text has them.
      const escape = mysql || (before?.end === start && before.text === 'e');
      // E'a' and, on the next line, 'b' are one text: the second has backslashes too.
      if (escaped >= 0 && escaped === tokens.length - 1) refuse('has a text in several pieces');
      if (escape && !mysql) escaped = tokens.length;
      const [end, text] = quoted(i, char, escape);
      add('string', text, start, (i = end));
    } else if (char === '"' || (dialect !== 'postgres' && char === '`')) {
      const [end, text] = quoted(i, char, false);
      add('name', text, start, (i = end));
    } else if (dialect === 'sqlite' && char === '[') {
      const end = sql.indexOf(']', i);
      if (end < 0) refuse('has a name without an end');
      add('name', sql.slice(i + 1, end), start, (i = end + 1));
    } else if (dialect === 'postgres' && char === '$' && /[0-9]/.test(next)) {
      const digits = match(/[0-9]*/y, sql, i + 1);
      i += 1 + digits.length;
      add('param', '', start, i, Number(digits) - 1);
    } else if (dialect === 'postgres' && char === '$' && match(DOLLAR_TAG, sql, i)) {
      const tag = match(DOLLAR_TAG, sql, i);
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) refuse('has a text without an end');
      i = end + tag.length;
      add('string', sql.slice(start + tag.length, end), start, i);
    } else if (dialect !== 'postgres' && char === '?') {
      // "?" is an operator in PostgreSQL. SQLite also has "?5".
      if (dialect === 'sqlite' && /[0-9]/.test(next)) {
        onDoubt('has a numbered parameter');
        i += match(/[0-9]*/y, sql, i + 1).length;
      }
      add('param', '', start, ++i, params++);
    } else if (dialect === 'sqlite' && /[:@$]/.test(char) && WORD_START.test(next)) {
      onDoubt('has a named parameter');
      add('param', '', start, (i += 1 + match(WORD, sql, i + 1).length), params++);
    } else if (WORD_START.test(char)) {
      const text = match(WORD, sql, i);
      i += text.length;
      const lower = text.toLowerCase();
      // U&"..." is a name written with codes.
      if (dialect === 'postgres' && lower === 'u' && /^&['"]/.test(sql.slice(i, i + 2))) {
        refuse('has a name or text written as U&');
      }
      add('word', lower, start, i);
    } else if (/[0-9]/.test(char)) {
      const text = match(NUMBER, sql, i).toLowerCase();
      i += text.length;
      // MySQL reads "1.0FROM users" and ".5FROM users" as a number and a keyword.
      // PostgreSQL did the same up to version 14, with whole numbers too.
      const isFraction = tokens.at(-1)?.text === '.' && tokens.at(-1)?.end === start;
      const isAfterName = ['name', 'word'].includes(tokens.at(-2)?.kind ?? '');
      const isGlued = mysql
        ? GLUED.test(isFraction && !isAfterName ? `0.${text}` : text)
        : !NUMBER_ALONE.test(text);
      if (isGlued) {
        refuse('has a number without a space after it');
      }
      // In MySQL a name can start with a digit: "2fa".
      const isName =
        mysql && /^[0-9]+[a-z_$]/.test(text) && !/^(0x[0-9a-f]+|0b[01]+|[0-9]+e[0-9]+)$/.test(text);
      add(isName ? 'word' : 'number', isName ? text : '', start, i);
    } else {
      const text = match(OPERATOR, sql, i);
      i += text.length;
      add('op', text, start, i);
    }
  }

  const open: number[] = [];
  tokens.forEach((token, index) => {
    token.up = open.at(-1) ?? -1;
    if (token.kind !== 'op') return;
    if (token.text === '(') open.push(index);
    if (token.text === ')') {
      const from = open.pop() ?? refuse('has brackets that do not match');
      token.pair = from;
      token.up = tokens[from].up;
      tokens[from].pair = index;
    }
  });
  if (open.length > 0) refuse('has brackets that do not match');
  return tokens;
}
