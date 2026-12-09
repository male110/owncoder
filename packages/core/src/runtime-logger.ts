import pino, { type Bindings, type Logger, type LoggerOptions } from "pino";
import pinoPretty from "pino-pretty";

export type RuntimeLogBindings = Bindings & {
  module: string;
};

const REDACT_PATHS = [
  "apiKey",
  "api_key",
  "authorization",
  "Authorization",
  "token",
  "accessToken",
  "refreshToken",
  "headers.authorization",
  "headers.Authorization",
  "*.apiKey",
  "*.api_key",
  "*.authorization",
  "*.Authorization",
  "*.token",
  "*.accessToken",
  "*.refreshToken",
];

const loggerOptions: LoggerOptions = {
  level: process.env.OWNCODER_LOG_LEVEL ?? process.env.LOG_LEVEL ?? "info",
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: REDACT_PATHS,
    censor: "[REDACTED]",
  },
};

const destination = process.env.NODE_ENV === "production"
  ? undefined
  : pinoPretty({
      colorize: process.stdout.isTTY,
      singleLine: true,
      translateTime: "SYS:standard",
      messageFormat: "[{module}] {msg}",
    });

const rootLogger = pino(loggerOptions, destination);

/** 创建带稳定模块名及可选关联上下文的结构化运行时日志记录器。 */
export function createRuntimeLogger(module: string, bindings: Bindings = {}): Logger {
  return rootLogger.child({ module, ...bindings });
}

/** 供需要统一接管输出的宿主读取根日志记录器。 */
export function getRuntimeLogger(): Logger {
  return rootLogger;
}
