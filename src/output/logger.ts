import chalk from "chalk";

export type LogLevel = "debug" | "info" | "warn" | "error";

let currentLevel: LogLevel = "info";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel];
}

export function debug(msg: string, ...args: unknown[]): void {
  if (shouldLog("debug")) {
    console.log(chalk.dim(`  [debug] ${msg}`), ...args);
  }
}

export function info(msg: string, ...args: unknown[]): void {
  if (shouldLog("info")) {
    console.log(`  ${msg}`, ...args);
  }
}

export function warn(msg: string, ...args: unknown[]): void {
  if (shouldLog("warn")) {
    console.log(chalk.yellow(`  ⚠ ${msg}`), ...args);
  }
}

export function error(msg: string, ...args: unknown[]): void {
  if (shouldLog("error")) {
    console.error(chalk.red(`  ✗ ${msg}`), ...args);
  }
}
