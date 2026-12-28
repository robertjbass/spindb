/**
 * Generated columns in a MariaDB -> MySQL dump.
 *
 * `mariadb-dump` writes the computed value of every generated column into its
 * INSERT rows. MariaDB ignores that value on restore; MySQL rejects the whole
 * statement with ERROR 3105 and accepts only the keyword `DEFAULT` there. So
 * the value is replaced with `DEFAULT` and MySQL computes it from the column's
 * expression, which the `CREATE TABLE` in the same dump already carries.
 *
 * The rewriter reads each `CREATE TABLE` to learn which positions are
 * generated, then edits only the rows of those tables. Everything else passes
 * through untouched. A row that does not have the expected number of values is
 * left as it is, so MySQL reports it instead of data landing in the wrong
 * column.
 *
 * It relies on two properties of a dump: newlines inside a value are escaped,
 * so a row never spans lines (a table or column name can), and strings use backslash escapes, because
 * mariadb-dump clears `sql_mode` for its own session.
 */

type TableColumns = {
  names: string[]
  generated: Set<string>
  counted: boolean
}

type OpenInsert = {
  table: TableColumns
  /** One entry per value in a row: true when the value must be replaced. */
  replace: boolean[]
}

const CREATE_TABLE = /^CREATE TABLE (?:IF NOT EXISTS )?(?=`)/i
const INSERT_INTO = /^(?:INSERT|REPLACE)\s+(?:IGNORE\s+)?INTO\s+(?=`)/i
const DELIMITER = /^DELIMITER\s+(\S+)/i
const GENERATED_CLAUSE = /\bAS\s*\(/i

/** Index just past the quoted section that opens at `start`, or -1 if open. */
function skipQuoted(text: string, start: number): number {
  const quote = text[start]
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i]
    if (char === '\\' && quote !== '`') {
      i++
    } else if (char === quote) {
      // A doubled quote is an escaped quote, not the end
      if (text[i + 1] !== quote) return i + 1
      i++
    }
  }
  return -1
}

function isQuote(char: string): boolean {
  return char === "'" || char === '"' || char === '`'
}

/**
 * Split the parenthesized list that opens at `open` on its top-level commas.
 * Returns the bounds of each item, or null when the list does not close.
 */
function splitList(
  text: string,
  open: number,
): { items: Array<[start: number, end: number]>; end: number } | null {
  const items: Array<[number, number]> = []
  let depth = 0
  let itemStart = open + 1

  for (let i = open; i < text.length; i++) {
    const char = text[i]
    if (isQuote(char)) {
      const next = skipQuoted(text, i)
      if (next === -1) return null
      i = next - 1
    } else if (char === '(') {
      depth++
    } else if (char === ')') {
      depth--
      if (depth === 0) {
        items.push([itemStart, i])
        return { items, end: i + 1 }
      }
    } else if (char === ',' && depth === 1) {
      items.push([itemStart, i])
      itemStart = i + 1
    }
  }
  return null
}

/** Drop quoted text and the contents of parentheses, leaving bare keywords. */
function keywordsOf(definition: string): string {
  let result = ''
  let depth = 0
  for (let i = 0; i < definition.length; i++) {
    const char = definition[i]
    if (isQuote(char)) {
      const next = skipQuoted(definition, i)
      if (next === -1) break
      i = next - 1
      continue
    }
    if (char === ')') depth--
    if (depth === 0) result += char
    if (char === '(') depth++
  }
  return result
}

function parseCreateTable(
  statement: string,
): { name: string; columns: TableColumns } | null {
  const nameStart = CREATE_TABLE.exec(statement)![0].length
  const nameEnd = skipQuoted(statement, nameStart)
  const open = nameEnd === -1 ? -1 : statement.indexOf('(', nameEnd)
  const list = open === -1 ? null : splitList(statement, open)
  if (!list) return null

  const names: string[] = []
  const generated = new Set<string>()
  for (const [start, end] of list.items) {
    const definition = statement.slice(start, end).trim()
    // Keys and constraints start with a keyword, columns with their name
    if (!definition.startsWith('`')) continue
    const column = definition.slice(0, skipQuoted(definition, 0))
    names.push(column)
    if (GENERATED_CLAUSE.test(keywordsOf(definition))) generated.add(column)
  }
  return {
    name: statement.slice(nameStart, nameEnd),
    columns: { names, generated, counted: false },
  }
}

export function createGeneratedColumnRewriter(): {
  /** `columns` counts the generated columns seen for the first time. */
  next: (line: string) => { line: string; columns: number }
} {
  const tables = new Map<string, TableColumns>()
  let createTable: string | null = null
  let insert: OpenInsert | null = null
  /** An INSERT whose table or column name continues on the next line. */
  let insertHeader: string | null = null
  let inRoutine = false

  function openInsert(line: string): { from: number } | 'unfinished' | null {
    const match = INSERT_INTO.exec(line)
    if (!match) return null
    const nameEnd = skipQuoted(line, match[0].length)
    if (nameEnd === -1) return 'unfinished'
    const table = tables.get(line.slice(match[0].length, nameEnd))
    if (!table) return null

    // A table with an INVISIBLE column is dumped with a column list
    let names = table.names
    let from = nameEnd
    const listOpen = /^\s*\(/.exec(line.slice(from, from + 16))
    if (listOpen) {
      const list = splitList(line, from + listOpen[0].length - 1)
      if (!list) return 'unfinished'
      names = list.items.map(([start, end]) => line.slice(start, end).trim())
      from = list.end
    }
    const values = /^\s*VALUES\b/i.exec(line.slice(from, from + 32))
    if (!values) return null

    insert = { table, replace: names.map((name) => table.generated.has(name)) }
    return { from: from + values[0].length }
  }

  function rewriteRows(line: string, from: number, open: OpenInsert): string {
    const { replace } = open
    let result = ''
    let copied = 0
    let position = from

    while (position < line.length) {
      const char = line[position]
      if (char === ';') {
        insert = null
        break
      }
      if (char !== '(') {
        position++
        continue
      }
      const row = splitList(line, position)
      if (!row) break
      if (row.items.length === replace.length) {
        row.items.forEach(([start, end], index) => {
          if (!replace[index]) return
          result += `${line.slice(copied, start)}DEFAULT`
          copied = end
        })
      }
      position = row.end
    }
    return result + line.slice(copied)
  }

  return {
    next(line) {
      // Not while a quoted name continues: the line is part of that name
      const delimiter =
        insert || createTable !== null || insertHeader !== null
          ? null
          : DELIMITER.exec(line)
      if (delimiter) inRoutine = delimiter[1] !== ';'
      // A trigger body can hold its own INSERT; it is the user's code
      if (inRoutine) return { line, columns: 0 }

      if (createTable !== null || CREATE_TABLE.test(line)) {
        createTable = createTable === null ? line : `${createTable}\n${line}`
        if (line.trimEnd().endsWith(';')) {
          const parsed = parseCreateTable(createTable)
          if (parsed) {
            createTable = null
            if (parsed.columns.generated.size > 0) {
              tables.set(parsed.name, parsed.columns)
            } else {
              tables.delete(parsed.name)
            }
          }
        }
        return { line, columns: 0 }
      }

      let from = 0
      if (!insert) {
        const header: string =
          insertHeader === null ? line : `${insertHeader}\n${line}`
        const opened = openInsert(header)
        insertHeader = opened === 'unfinished' ? header : null
        if (opened === null || opened === 'unfinished') {
          return { line, columns: 0 }
        }
        from = opened.from - (header.length - line.length)
      }
      const open = insert as unknown as OpenInsert
      const rewritten = rewriteRows(line, from, open)
      if (rewritten === line || open.table.counted) {
        return { line: rewritten, columns: 0 }
      }
      open.table.counted = true
      return { line: rewritten, columns: open.table.generated.size }
    },
  }
}
