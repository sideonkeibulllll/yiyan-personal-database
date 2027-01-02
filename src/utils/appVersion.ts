/**
 * 应用版本（读取 package.json，避免多处手写漂移）
 *
 * package.json 是版本登记处之一（发版时与 build.gradle、cloudBackupService 同步改）。
 */
import pkg from '../../package.json';

export const APP_VERSION: string = pkg.version;
