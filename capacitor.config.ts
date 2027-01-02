import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.yiyan.memorydb',
  appName: '记忆库',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
  plugins: {
    // 原生 HTTP（patch WebView fetch）保留给其他需要绕过混合内容的请求；
    // 设备互通（v7.7.0 起）不走这里：客户端由 SyncServer 插件原生发出，服务端为原生自研 HTTP。
    CapacitorHttp: {
      enabled: true,
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#0a0a0f',
    },
    SQLite: {
      iosDatabaseLocation: 'Library/LocalDatabase',
      iosIsEncryption: false,
      iosKeychainPrefix: 'yiyan',
      iosBiometric: {
        biometricAuth: false,
        biometricTitle: 'Biometric login for capacitor sqlite',
      },
      androidDatabaseLocation: 'databases',
      androidIsEncryption: false,
    },
  },
};

export default config;
