import { describe, it } from 'node:test'
import { existsSync, readFileSync } from 'fs'
import { assertEqual } from '../utils/assertions'
import {
  breaksAsArgument,
  psqlScript,
  withSqlFile,
} from '../../core/windows-sql'

describe('SQL on Windows', () => {
  it('keeps only non-ASCII SQL off the command line, and only there', () => {
    assertEqual(breaksAsArgument("SELECT 'é'", 'win32'), true, 'Windows')
    assertEqual(breaksAsArgument("SELECT 'e\n'", 'win32'), false, 'ASCII')
    assertEqual(breaksAsArgument("SELECT 'é'", 'darwin'), false, 'macOS')
  })

  it('sends the SQL to psql unchanged, whatever it contains', () => {
    const sql = "BEGIN; DELETE FROM t; SELECT '$spindb$ é'"
    assertEqual(
      psqlScript(sql).endsWith(`SELECT $spindb1$${sql}\n$spindb1$ \\gexec\n`),
      true,
      'Quoted with a tag the SQL does not contain',
    )
    assertEqual(psqlScript('\\dt é').includes('gexec'), false, 'psql command')
  })

  it('removes the file it wrote', async () => {
    let path = ''
    const text = await withSqlFile("SELECT '你'", async (file) => {
      path = file
      return readFileSync(file, 'utf-8')
    })
    assertEqual(text, "SELECT '你'", 'Content')
    assertEqual(existsSync(path), false, 'Removed')
  })
})
