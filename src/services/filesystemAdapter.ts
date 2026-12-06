/**
 * Filesystem 适配器
 *
 * 提供与 @capacitor/filesystem 兼容的 Filesystem 和 Directory 接口
 */
import { Filesystem as CapFilesystem, Directory as CapDirectory } from '@capacitor/filesystem';

/** Directory 枚举（兼容 Capacitor） */
export const Directory = CapDirectory;
/** Directory 类型别名（兼容 Capacitor） */
export type Directory = CapDirectory;

/** 统一使用 @capacitor/filesystem 实现 */
export const Filesystem = CapFilesystem;
