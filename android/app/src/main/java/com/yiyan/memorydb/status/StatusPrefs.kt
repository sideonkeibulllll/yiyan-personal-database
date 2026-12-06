package com.yiyan.memorydb.status

/**
 * 在线状态 · 共享键名（v6.1.0）
 *
 * 插件（StatusReporterPlugin）写、前台服务（StatusReportService）读，
 * 两边必须用同一套键 —— 改名字务必同时改这里和 JS 侧 statusReporter.ts 的字段名。
 *
 * 存 SharedPreferences 而不是 localStorage 的原因：
 * 前台服务在 app 进程里跑、但拿不到 WebView 的 localStorage，
 * 配置只能靠原生能读的存储传递。
 */
object StatusPrefs {
    const val PREFS_NAME = "yiyan_presence"

    /** 总开关（关掉 = 服务不启动） */
    const val KEY_ENABLED = "enabled"
    /** 是否监听所有其他应用（= 服务是否常驻 + 是否查 UsageStats） */
    const val KEY_WATCH_OTHERS = "watch_others"
    /** 设备显示名（服务器的 show_name） */
    const val KEY_DEVICE_NAME = "device_name"
    /** 上报密钥（手填） */
    const val KEY_SECRET = "secret"
    /** 状态页地址（末尾不带 /） */
    const val KEY_SERVER = "server"
    /** 当前页面名（前端 push 进来，形如「聊天」） */
    const val KEY_PAGE = "page"
    /** 最近一次上报的 status（给面板 / 日志看） */
    const val KEY_LAST_STATUS = "last_status"
    /** 最近一次错误（连不上、401 等） */
    const val KEY_LAST_ERROR = "last_error"
    /** 最近一次成功上报的时间戳（毫秒） */
    const val KEY_LAST_SENT_AT = "last_sent_at"

    /** 服务器地址留空时的兜底（与 JS 侧 DEFAULT_PRESENCE_SERVER 一致） */
    const val DEFAULT_SERVER = "https://sleepy.traesite.cn"

    /** 设备固定 ID（多台设备靠它区分；不随设备名变） */
    const val DEVICE_ID = "yiyan-android"

    /** 应用自称（状态前缀；与 strings.xml 的 app_name 一致） */
    const val APP_LABEL = "记忆库"
}
