import { describe, it } from 'node:test'
import { existsSync, readFileSync } from 'fs'
import { assertEqual } from '../utils/assertions'
import { breaksAsArgument, withSqlFile } from '../../core/windows-sql'

describe('SQL on Windows', () => {
  it('keeps only non-ASCII SQL off the command line, and only there', () => {
    assertEqual(breaksAsArgument("SELECT 'é'", 'win32'), true, 'Windows')
    assertEqual(breaksAsArgument("SELECT 'e\n'", 'win32'), false, 'ASCII')
    assertEqual(breaksAsArgument("SELECT 'é'", 'darwin'), false, 'macOS')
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
