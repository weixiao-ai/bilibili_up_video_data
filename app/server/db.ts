import "server-only";
import mysql, { type Pool } from "mysql2/promise";

let pool: Pool | null = null;

function required(name: "DB_HOST" | "DB_USER" | "DB_PASSWORD" | "DB_NAME") {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required database setting: ${name}`);
  return value;
}

export function databasePool() {
  if (pool) return pool;
  const port = Number(process.env.DB_PORT ?? "3306");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid DB_PORT");
  const database = required("DB_NAME");
  if (!/^[A-Za-z0-9_]+$/.test(database)) throw new Error("Invalid DB_NAME");
  pool = mysql.createPool({
    host: required("DB_HOST"),
    port,
    user: required("DB_USER"),
    password: required("DB_PASSWORD"),
    database,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 20,
    connectTimeout: 8_000,
    timezone: "+08:00",
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    charset: "utf8mb4",
  });
  return pool;
}
