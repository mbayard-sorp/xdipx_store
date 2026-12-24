import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import * as schema from '../../db/schema'
import { installNeonWakeLog } from './neon-wake-log.server'

installNeonWakeLog()

const sql = neon(process.env['DATABASE_URL']!)
export const db = drizzle(sql, { schema })

export type DB = typeof db
