package app.floatphone.shell
import android.speech.SpeechRecognizer
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.os.Bundle

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.text.TextUtils
import android.util.Base64
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * 通话浮窗服务：把正在进行的通话做成能浮在其他 App 上层的原生小窗。
 *
 * 为什么必须原生：网页里的悬浮元素出不了浏览器窗口，用户切到微信/视频，
 * 通话小窗随之消失。这里用 WindowManager + TYPE_APPLICATION_OVERLAY 挂到
 * 系统层级，任何 App 前台时都看得见。
 *
 * 职责边界：本服务只做「显示与交互」（绘制、拖动、缩放、按钮、快捷回复框），
 * 音频与对话逻辑仍归网页。交互经 ShellBus 以 CustomEvent 投回页面：
 *   restore —— 点浮窗回全屏；hangup —— 挂断；reply —— 快捷回复文本；
 *   tick    —— 每秒心跳，带 seconds（时长）。
 * 后台 WebView 的 setInterval 会被系统节流甚至冻结，自动搭话因此可能停摆；
 * 把计时器搬到原生、每秒戳一下页面，是「切出去也能一直聊」的关键。
 *
 * 前台服务：Android 8+ 后台服务随时可被杀，故 startForeground 常驻，
 * 顺带把进程钉住，网页的 TTS 才不至于切走后被掐。
 */
/**
 * 长按浮窗弹出的快捷回复条配色。
 *
 * 原先这些颜色写死在本文件里（深底 + 蓝按钮），想换只能改代码重编。现在抽成几套
 * 预设：网页侧「设置 → 通话浮窗外观」选一套，键名经 AndroidShell.setOverlayTheme()
 * 存进 SharedPreferences；换主题时已弹出的回复条就地重绘，不用重开通话。
 */
data class ReplyTheme(
    val key: String,
    val label: String,
    /** 条身底色 */
    val bar: Int,
    /** 输入文字 */
    val text: Int,
    /** 占位文字 */
    val hint: Int,
    /** 发送键底色 */
    val accent: Int,
    /** 发送键文字（浅色底上白字会看不清，故单列一项） */
    val sendText: Int,
    /** 次要按钮（收起）文字 */
    val muted: Int,
) {
    companion object {
        /**
         * 兜底预设键。
         *
         * 这里单独定义一份、而不是用 CallOverlayService.Companion 里的同名常量：
         * data class 的伴生对象与外层 Service 的伴生对象是两个作用域，前者看不到后者，
         * 直接引用会编译不过（Unresolved reference）。ReplyTheme 保持自成一体，
         * 也不该反过来依赖 Service。
         */
        private const val THEME_DEFAULT = "dark"

        fun build(key: String, label: String, bar: Long, text: Long, hint: Long, accent: Long, sendText: Long, muted: Long) =
            ReplyTheme(key, label, bar.toInt(), text.toInt(), hint.toInt(), accent.toInt(), sendText.toInt(), muted.toInt())

        val DARK = build("dark", "暗夜", 0xED191919, 0xFFFFFFFF, 0xFFABABAB, 0xFF525252, 0xFFFFFFFF, 0xFFDDDDDD)
        val LIGHT = build("light", "浅色", 0xF2FFFFFF, 0xFF1B1B22, 0xFF8A93A6, 0xFF3B82F6, 0xFFFFFFFF, 0xFF5A6270)
        val OCEAN = build("ocean", "深海", 0xF20E1A2B, 0xFFFFFFFF, 0xFF7E8DA6, 0xFF4C8DFF, 0xFFFFFFFF, 0xFF9FB0C9)
        val SAKURA = build("sakura", "樱粉", 0xF22A1B24, 0xFFFFFFFF, 0xFFB08A9C, 0xFFE56B9A, 0xFFFFFFFF, 0xFFC9A3B3)
        val BAMBOO = build("bamboo", "青竹", 0xF2152419, 0xFFFFFFFF, 0xFF8AA694, 0xFF30A46C, 0xFFFFFFFF, 0xFFA3C9B3)
        val VIOLET = build("violet", "夜幕", 0xF21D182B, 0xFFFFFFFF, 0xFF938AA6, 0xFF9B6BFF, 0xFFFFFFFF, 0xFFB3A9C9)

        val ALL = listOf(DARK, LIGHT, OCEAN, SAKURA, BAMBOO, VIOLET)

        fun of(key: String?): ReplyTheme = ALL.firstOrNull { it.key == key } ?: DARK

        /** 只认 #RRGGBB；解析不出就用兜底色。带 alpha 的 #AARRGGBB 也接受。 */
        private fun parseColor(value: String?, fallback: Int): Int {
            if (value.isNullOrBlank()) return fallback
            return runCatching { Color.parseColor(value.trim()) }.getOrDefault(fallback)
        }

        /**
         * 从网页下发的这份 JSON 构造实际配色：
         * `{ "key": "dark", "custom": { "bar": "#223344", "barAlpha": 0.8, ... } }`
         *
         * 设计成「预设打底 + 逐项覆盖」：用户想一键换色就选预设，想细调就只覆盖某些项，
         * 没动到的仍跟随预设，不必把八项全存一遍。老版本只存一个主题键，这里也兼容。
         */
        fun fromJson(json: String?): ReplyTheme {
            val base = of(THEME_DEFAULT)
            if (json.isNullOrBlank()) return base
            val root = runCatching { JSONObject(json) }.getOrNull() ?: return base
            val theme = of(root.optString("key", THEME_DEFAULT))
            val custom = root.optJSONObject("custom") ?: return theme
            // barAlpha 与 bar 分开：条身底色只存 RGB，透明度单独一项，
            // 免得在 #RRGGBBAA 与 #AARRGGBB 两种写法之间来回出错。
            val alpha = custom.optDouble("barAlpha", -1.0)
                .takeIf { it in 0.0..1.0 }
                ?.let { (it * 255).toInt() } ?: -1
            val barColor = custom.optString("bar", "")
            val bar = if (barColor.isNotBlank() && alpha >= 0) {
                (alpha shl 24) or (parseColor(barColor, theme.bar and 0x00FFFFFF) and 0x00FFFFFF)
            } else if (barColor.isNotBlank()) {
                parseColor(barColor, theme.bar)
            } else if (alpha >= 0) {
                (alpha shl 24) or (theme.bar and 0x00FFFFFF)
            } else {
                theme.bar
            }
            return theme.copy(
                bar = bar,
                text = parseColor(custom.optString("text", ""), theme.text),
                hint = parseColor(custom.optString("hint", ""), theme.hint),
                accent = parseColor(custom.optString("accent", ""), theme.accent),
                sendText = parseColor(custom.optString("sendText", ""), theme.sendText),
                muted = parseColor(custom.optString("muted", ""), theme.muted),
            )
        }
    }
}

class CallOverlayService : Service() {

    companion object {
        private const val CH_OVERLAY = "shell_call_overlay"
        private const val NOTIF_ID = 3
        private const val PREFS = "call_overlay_prefs"

        const val ACTION_START = "app.floatphone.shell.OVERLAY_START"
        /** 切到后台：把预热好的窗口显示出来（不再从后台启动服务） */
        const val ACTION_SHOW = "app.floatphone.shell.OVERLAY_SHOW"
        /** 回到前台：把窗口藏起来，服务继续活着，下次切后台秒显 */
        const val ACTION_HIDE = "app.floatphone.shell.OVERLAY_HIDE"
        const val ACTION_UPDATE = "app.floatphone.shell.OVERLAY_UPDATE"
        const val ACTION_STOP = "app.floatphone.shell.OVERLAY_STOP"

        const val EXTRA_NAME = "name"
        const val EXTRA_AVATAR = "avatar"
        const val EXTRA_META = "meta"
        const val EXTRA_CALL_ID = "call_id"

        /**
         * 头像经 Intent 传不过去。
         *
         * Binder 事务上限约 1MB，而头像可能是几 MB 的 data URL（base64 还要再涨 1/3），
         * 直接 putExtra 会抛 TransactionTooLargeException，服务压根起不来——
         * 表现就是「浮窗不出现」，而失败原因只有翻诊断才看得到。
         * 这里把内联头像落成 cacheDir 里的文件，Intent 只带路径。
         *
         * http(s) 直链与已是路径的值原样返回。
         */
        fun prepareAvatarRef(context: Context, avatar: String): String {
            val value = avatar.trim()
            if (value.isEmpty()) return ""
            if (!value.startsWith("data:image/")) return value
            return runCatching {
                val comma = value.indexOf(',')
                if (comma < 0) return@runCatching ""
                val bytes = Base64.decode(value.substring(comma + 1), Base64.DEFAULT)
                // 固定文件名：每次覆盖，不会在缓存里越堆越多
                val file = File(context.cacheDir, "call_overlay_avatar.img")
                file.writeBytes(bytes)
                file.absolutePath
            }.getOrDefault("")
        }
        /** 网页传来的「已通话秒数」——浮窗是切出去才建的，不能从 0 自己数 */
        const val EXTRA_ELAPSED = "elapsed"

        /**
         * 快捷回复条配色（在网页侧「通话浮窗外观」里调，存 SharedPreferences）。
         *
         * 存的是网页下发的整份 JSON（预设键 + 逐项自定义），见 ReplyTheme.fromJson。
         * 旧版本这里只存一个主题键，读取时若发现不是 JSON 就按老格式兼容。
         */
        const val PREF_THEME = "overlay_theme"
        const val THEME_DEFAULT = "dark"
        /** 旧版遗留的纯主题键存储位（1.0.5 及以前），读取时兜底用 */
        private const val PREF_THEME_LEGACY = "overlay_theme_key"

        private const val MIN_W_DP = 144
        private const val MIN_H_DP = 64
        private const val MAX_W_DP = 320
        private const val MAX_H_DP = 460
        private const val DEFAULT_W_DP = 176
        private const val DEFAULT_H_DP = 64
        private const val EDGE_DP = 14

        @Volatile
        private var running = false

        /** 启动浮窗服务。返回是否真的起来了；失败原因记进 lastError 供诊断查看。 */
        fun start(context: Context, name: String, avatar: String, meta: String, callId: String, elapsedSeconds: Int): Boolean {
            val intent = Intent(context, CallOverlayService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_NAME, name)
                putExtra(EXTRA_AVATAR, avatar)
                putExtra(EXTRA_META, meta)
                putExtra(EXTRA_CALL_ID, callId)
                putExtra(EXTRA_ELAPSED, elapsedSeconds)
            }
            // 这里不能吞掉异常：Android 12+ 从后台启动前台服务会抛
            // ForegroundServiceStartNotAllowedException，正是「浮窗偶尔不出现」的成因，
            // 记下来才能在诊断面板里看到，而不是只看到一个不出现的浮窗。
            return runCatching {
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
                else context.startService(intent)
                true
            }.getOrElse { error ->
                recordError("startForegroundService", error)
                false
            }
        }

        fun update(context: Context, name: String, avatar: String, meta: String, elapsedSeconds: Int) {
            if (!running) return
            runCatching {
                context.startService(Intent(context, CallOverlayService::class.java).apply {
                    action = ACTION_UPDATE
                    putExtra(EXTRA_NAME, name)
                    putExtra(EXTRA_AVATAR, avatar)
                    putExtra(EXTRA_META, meta)
                    putExtra(EXTRA_ELAPSED, elapsedSeconds)
                })
            }
        }

        fun stop(context: Context) {
            if (!running) return
            runCatching {
                context.startService(Intent(context, CallOverlayService::class.java).apply { action = ACTION_STOP })
            }
        }

        /**
         * 更新「待发 N」角标。
         *
         * 走同进程实例直改，不另开 Intent 动作：角标是高频小改动（用户每发一条消息
         * 就要变一次），为它排队一个 Service Intent 既慢又没必要。实例不在（没在通话）
         * 时静默忽略。
         */
        fun finishScreenshot(id: String, message: String) {
            val service = liveInstance ?: return
            service.main.post {
                if (id != service.currentCallId) return@post
                service.shotPendingAt = 0L
                if (message.isNotBlank()) service.toast(message)
            }
        }

        fun updateCaption(id: String, text: String, sentenceId: String = "") {
            val service = liveInstance ?: return
            service.main.post {
                if (id != service.currentCallId) return@post
                if (service.sentenceId == sentenceId && service.caption == text) return@post
                service.sentenceId = sentenceId
                service.caption = text
                service.showCaptionPeek()
                service.bubble?.apply {
                    animate().cancel()
                    this.text = text.ifBlank { "通话中…" }
                    alpha = .45f
                    translationY = service.dp(4).toFloat()
                    animate().alpha(1f).translationY(0f).setDuration(220)
                        .setInterpolator(android.view.animation.DecelerateInterpolator()).start()
                }
            }
        }

        fun updatePending(context: Context, count: Int) {
            liveInstance?.applyPendingCount(count)
        }

        /**
         * 麦克风权限刚被允许时，给已经在跑的通话前台服务补挂 microphone 类型。
         *
         * 通话接通那一刻若还没授权，服务只挂了 mediaPlayback；等用户按下麦克风、
         * 系统权限弹窗点了「允许」，就必须立刻升级类型，否则接下来切到后台
         * （浮窗状态）麦克风就又被系统掐掉。没在通话时什么也不做。
         */
        fun promoteMicForeground(context: Context) {
            val instance = liveInstance ?: return
            if (instance.micTypeAttached) return
            instance.main.post { runCatching { instance.attachForeground() } }
        }

        /**
         * 浮窗「按住说话」转写结果回填（网页调 AndroidShell.setOverlayReplyDraft）。
         *
         * 只接受当前录音的转写结果。
         * 返回 false 表示当前没有活着的浮窗实例（通话已结束）。
         */
        fun fillReplyError(message: String, id: String? = null): Boolean {
            val instance = liveInstance ?: return false
            instance.main.post {
                if (!instance.micAwaitReply || (id != null && id != instance.micId)) return@post
                instance.micAwaitReply = false
                instance.main.removeCallbacks(instance.micReplyTimeout)
                instance.replyHold?.text = "按住说话"
                instance.toast(message.take(240))
            }
            return true
        }

        fun fillReplyDraft(text: String, id: String? = null): Boolean {
            val instance = liveInstance ?: return false
            instance.main.post { if (instance.micAwaitReply && (id == null || id == instance.micId)) instance.applyReplyDraft(text) }
            return true
        }

        /**
         * 显示浮窗（App 刚切到后台时调用）。
         *
         * 注意这里用 startService 而不是 startForegroundService：服务在通话接通时
         * 就已经在前台预热好了（见 ACTION_START 注释）。Android 12+ 禁止 App 在
         * 后台启动前台服务，而「切出去」正是后台——过去在这里调 startForegroundService，
         * 被系统拒绝、异常又被吞掉，表现就是「浮窗有时不弹，但声音照旧」。
         */
        fun show(context: Context) {
            // 优先同进程直接操作实例：绕开 Android 12+ 对后台启动服务的限制，
            // 也免掉 Intent 投递的时序竞态（竞态会让「刚接通就切出去」这一下落空）。
            val instance = liveInstance
            if (instance != null) {
                instance.main.post { instance.showOverlay(true) }
                return
            }
            if (!running) return
            runCatching {
                context.startService(Intent(context, CallOverlayService::class.java).apply { action = ACTION_SHOW })
            }
        }

        /**
         * 宿主 Activity 进入后台（onStop）：把预热好的浮窗亮出来。
         *
         * 这是浮窗可见性的主路径，不再只依赖网页的 visibilitychange + 桥调用。
         * 原因：App 一退到后台，WebView 的 JS 随时会被系统冻结或节流，那条
         * 「网页通知原生显示」的链路本身就会断——表现正是「退出去以后浮窗不弹，
         * 但声音照旧」（放音在原生/媒体通道，不依赖网页）。而 Activity 的
         * onStop/onStart 是系统直接给的，不受 JS 是否还在跑影响。
         *
         * 实例不存在（当前没在通话、或预热失败）：什么都不做。此刻 App 已在
         * 后台，绝不能在这里 startForegroundService，系统会直接拒绝。
         */
        fun onHostBackground() {
            hostInForeground = false
            val instance = liveInstance ?: return
            instance.main.post { instance.showOverlay(true) }
        }

        /** 宿主 Activity 回到前台（onStart）：把浮窗藏起来，服务继续跑。 */
        fun onHostForeground() {
            hostInForeground = true
            val instance = liveInstance ?: return
            instance.main.post {
                instance.showOverlay(false)
                instance.removeReplyBar()
            }
        }

        /** 隐藏浮窗（回到 App 前台时调用）：服务继续活着，下次切出去秒显。 */
        fun hide(context: Context) {
            if (!running) return
            runCatching {
                context.startService(Intent(context, CallOverlayService::class.java).apply { action = ACTION_HIDE })
            }
        }

        /** 正在运行的实例：主题改动时用它把已弹出的回复条就地重绘。 */
        @Volatile
        private var liveInstance: CallOverlayService? = null

        /**
         * 宿主 Activity 是否在前台。
         *
         * 用于堵一个时序漏洞：用户拨号后立刻切走，那 3 秒接通动画结束时 App 已在
         * 后台，此刻 startForegroundService 会被 Android 12+ 拒绝、浮窗建不出来。
         * 有了这个标记，ACTION_START 就能判断「该不该立刻亮出来」——预热动作本身
         * 仍在通话屏挂载时（前台）完成，不受限制。
         */
        @Volatile
        private var hostInForeground = true

        /** 读取存下的配色 JSON（原始串，交给 ReplyTheme.fromJson 解析）。 */
        fun currentThemeJson(context: Context): String {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val raw = prefs.getString(PREF_THEME, null)
            // 老版本存的是裸键（dark/light…），转成新格式，保证升级后颜色不丢
            if (!raw.isNullOrBlank() && !raw.trimStart().startsWith("{")) {
                return "{\"key\":\"" + ReplyTheme.of(raw).key + "\"}"
            }
            if (raw.isNullOrBlank()) {
                val legacy = prefs.getString(PREF_THEME_LEGACY, null)
                if (!legacy.isNullOrBlank()) return "{\"key\":\"" + ReplyTheme.of(legacy).key + "\"}"
            }
            return raw ?: ""
        }

        /** 写入配色 JSON（网页侧「通话浮窗外观」下发），并让已弹出的回复条即时重绘。 */
        fun setThemeJson(context: Context, json: String) {
            runCatching {
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit().putString(PREF_THEME, json).apply()
            }
            liveInstance?.applyThemeJson(json)
        }

        /** 浮窗权限是否已授予（Android 6+ 需用户在系统设置里手动开）。 */
        fun canDraw(context: Context): Boolean =
            Build.VERSION.SDK_INT < 23 || android.provider.Settings.canDrawOverlays(context)

        /**
         * 最近一次失败的描述。
         *
         * 浮窗这条链路上全是 runCatching——好处是不会因为浮窗异常拖垮通话，
         * 坏处是「不出现」时没有任何线索，只能靠猜。这里把最后一次失败原因记下来，
         * 经 debugInfo 传给网页，在「通话浮窗外观 → 诊断」里直接看。
         */
        @Volatile
        private var lastError: String = ""

        private fun recordError(where: String, error: Throwable) {
            lastError = "$where: ${error.javaClass.simpleName}: ${error.message}"
        }

        /**
         * 浮窗内部状态快照（JSON），给网页诊断面板用。
         *
         * 排查「浮窗怎么又不见了」要看的就是这几项：
         *   canDraw false        → 权限没给，系统不允许画浮层
         *   running false        → 服务没跑起来（多半是后台启动被系统拒了）
         *   hasInstance false    → 服务在跑但没有活动实例（通话没接到 START）
         *   windowAdded false    → 窗口没挂上（addView 失败，见 lastError）
         *   visible false        → 窗口挂上了但被藏起来（App 判定为前台）
         */
        fun debugInfo(context: Context): String {
            val instance = liveInstance
            return runCatching {
                JSONObject()
                    .put("canDraw", canDraw(context))
                    .put("running", running)
                    .put("hostInForeground", hostInForeground)
                    .put("hasInstance", instance != null)
                    .put("windowAdded", instance?.rootView != null)
                    .put("visible", instance?.overlayVisible == true)
                    .put("lastError", lastError)
                    .toString()
            }.getOrDefault("{}")
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val speechTimeout = Runnable {
        stopLive()
        replyInput?.setText(draftBefore)
        toast("实时识别超时，请重试")
    }
    private lateinit var windowManager: WindowManager

    private var charName = ""
    private var avatarUrl = ""
    private var metaText = ""
    private var sentenceId = ""
    private var caption = ""
    private var bubble: TextView? = null
    private var currentCallId = ""
    private var collapsedToEdge = false


    // 时长基准：网页把「已通话秒数」传进来，这里记下基准点，之后按墙钟推算。
    // 不自己从 0 开始数——浮窗是切到后台才创建的，从头数会和网页计时对不上。
    private var baseSeconds: Int = 0
    private var baseAtMillis: Long = 0L
    private var heartbeat: Thread? = null
    @Volatile private var stopped = false

    private val avatarClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .build()

    private var avatarBitmap: Bitmap? = null
    private var lastAvatarUrl = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        createChannel()
        attachForeground()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                // 通话一接通就在前台把服务暖好：窗口建出来但先藏着，切后台再亮。
                //
                // 为什么不是等到切出去再建：Android 12+ 禁止 App 从后台启动前台服务，
                // 而「用户切到别的 App」那一刻，本 App 恰好就在后台。过去直接在那时
                // startForegroundService，被系统拒绝、异常又被静默吞掉，浮窗就再也
                // 弹不出来（声音照旧，因为放音是 WebView 的事，不依赖浮窗）。
                charName = intent.getStringExtra(EXTRA_NAME).orEmpty()
                avatarUrl = intent.getStringExtra(EXTRA_AVATAR).orEmpty()
                metaText = intent.getStringExtra(EXTRA_META).orEmpty()
                val nextId = intent.getStringExtra(EXTRA_CALL_ID).orEmpty()
                if (currentCallId != nextId) {
                    if (collapsedToEdge) setEdgeCollapsed(false)
                    removeReplyBar()
                    sentenceId = ""
                    caption = ""
                    bubble?.text = "通话中…"
                }
                currentCallId = nextId
                running = true
                stopped = false
                // 登记实例：主题改动时要靠它把已弹出的回复条就地重绘
                liveInstance = this
                setElapsedBase(intent.getIntExtra(EXTRA_ELAPSED, 0))
                // 正常情况下预热只建窗口不显示，等切后台再亮；
                // 但若此刻 App 已在后台（拨号中途切走），就直接显示出来。
                showOverlay(visible = !hostInForeground)
                startHeartbeat()
            }
            ACTION_SHOW -> {
                // 切到后台：把预热好的窗口亮出来（服务早已在前台运行，
                // 这里只是改可见性，不涉及「后台启动前台服务」的限制）
                showOverlay(visible = true)
            }
            ACTION_HIDE -> {
                // 回到前台：只把窗口藏起来，服务继续跑，计时与自动搭话不断
                showOverlay(visible = false)
                removeReplyBar()
            }
            ACTION_UPDATE -> {
                val name = intent.getStringExtra(EXTRA_NAME).orEmpty()
                val meta = intent.getStringExtra(EXTRA_META).orEmpty()
                val avatar = intent.getStringExtra(EXTRA_AVATAR).orEmpty()
                charName = name
                metaText = meta
                // 页面在后台冻结时它对时长的认知会滞后；每次更新顺带校准基准，
                // 保证「通话记录里的时长」与浮窗显示的是同一个数。
                // 只在「网页给的值更大」时才校准基准。
                // 无条件覆盖会有个坑：页面在后台被系统冻结时，它报上来的秒数会停在旧值，
                // 每 10 秒一次的回灌于是把浮窗时间往回拽——用户看到的就是时长来回跳。
                if (intent.hasExtra(EXTRA_ELAPSED)) {
                    val reported = intent.getIntExtra(EXTRA_ELAPSED, 0)
                    if (reported > currentElapsed()) setElapsedBase(reported)
                }
                if (avatar != avatarUrl) {
                    avatarUrl = avatar
                    refreshAvatarAsync()
                }
                main.post { renderOverlay() }
            }
            ACTION_STOP -> {
                teardown()
                return START_NOT_STICKY
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        teardown()
        super.onDestroy()
    }

    /** 记下时长基准：从现在起，已通话秒数 = base + 经过的墙钟时间。 */
    private fun setElapsedBase(seconds: Int) {
        baseSeconds = seconds.coerceAtLeast(0)
        baseAtMillis = System.currentTimeMillis()
    }

    /** 当前已通话秒数（按墙钟推算，不依赖心跳是否准点）。 */
    private fun currentElapsed(): Int = runCatching {
        baseSeconds + ((System.currentTimeMillis() - baseAtMillis) / 1000L).toInt()
    }.getOrDefault(baseSeconds)

    private fun teardown() {
        stopped = true
        running = false
        if (liveInstance === this) liveInstance = null
        heartbeat?.interrupt()
        heartbeat = null
        removeReplyBar()
        main.removeCallbacks(hideCaptionPeek)
        rootView?.let { view -> runCatching { windowManager.removeView(view) } }
        rootView = null
        stopForeground(true)
        stopSelf()
    }

    /**
     * 心跳：每秒把时长与 tick 事件推给网页。
     * 页面侧据此驱动通话计时与自动搭话，绕开后台 WebView 定时器被冻结的问题。
     * 页面已不可用（WebView 已销毁）时不再空转。
     */
    private fun startHeartbeat() {
        // 已在跑就不再起第二条：浮窗被反复 START 时，每来一次都新起线程的话，
        // 旧线程因为 stopped 被置回 false 而不会退出，心跳线程会越积越多。
        if (heartbeat?.isAlive == true) return
        heartbeat = Thread {
            while (!stopped && !Thread.currentThread().isInterrupted) {
                try { Thread.sleep(1000) } catch (e: InterruptedException) { break }
                if (stopped) break
                val elapsed = currentElapsed()
                // 时长由原生维护并刷新：网页被系统冻结时也照常走秒，不依赖回调
                main.post { renderMeta() }
                if (!ShellBus.isWebAlive()) continue
                ShellBus.dispatchOverlayEvent(
                    "tick",
                    JSONObject().put("seconds", elapsed).put("callId", currentCallId),
                )
            }
        }.also { it.name = "call-overlay-heartbeat"; it.start() }
    }

    // ── 通知 ──

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        runCatching {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CH_OVERLAY, "通话浮窗", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "通话期间在其他应用上层显示小窗"
                    setShowBadge(false)
                },
            )
        }
    }

    private fun buildNotification(): android.app.Notification = buildOverlayNotification()

    /** 是否已把 microphone 类型挂到前台服务上（没挂上，切后台就开不了麦）。 */
    @Volatile
    private var micTypeAttached = false

    /**
     * 把服务提到前台。
     *
     * 除 mediaPlayback 外，拿到 RECORD_AUDIO 时再叠加 microphone 类型：
     * Android 11+ 只在「带 microphone 类型的前台服务」运行时才允许后台开麦，
     * 否则 WebView 的 getUserMedia 直接 NotAllowedError——系统设置里麦克风权限
     * 开成「始终允许」也一样。通话浮窗就是后台状态，用户在浮窗里、或把 App
     * 切走后再按网页上的麦克风，卡的就是这一层。
     */
    private fun attachForeground() {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification)
            return
        }
        val micGranted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (micGranted) {
            val types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            if (runCatching { startForeground(NOTIF_ID, notification, types) }.isSuccess) {
                micTypeAttached = true
                return
            }
            // 通话进行到一半才发现权限、此时又恰好不在前台时，系统会拒绝
            // 追加 microphone 类型；退回纯 mediaPlayback，让通知栏别断档。
        }
        runCatching { startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) }
        micTypeAttached = false
    }

    private fun buildOverlayNotification(): android.app.Notification {
        val back = PendingIntent.getActivity(
            this, 71,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CH_OVERLAY)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(charName.ifBlank { "通话进行中" })
            .setContentText(if (metaText.isBlank()) "点按返回小手机" else "$metaText · 点按返回小手机")
            .setOngoing(true)
            .setContentIntent(back)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun updateNotification() {
        runCatching { getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildOverlayNotification()) }
    }

    // ── 浮窗几何 ──

    private var rootView: View? = null
    private var rootLayout: FrameLayout? = null
    /** 浮窗是否应该可见。预热时窗口已建好但先藏着，真正的显隐由它决定，
     *  这样「切后台」与「建窗口」两条时序谁先到都不会错。 */
    private var overlayVisible = false
    private var bgImage: ImageView? = null
    private var metaView: TextView? = null
    /** 左上角「待发 N」角标：网页侧队列里还有没轮到的消息时显示，
     *  让人知道话没丢、只是在等角色说完。和网页小窗的角标对齐。 */
    private var badgeView: TextView? = null
    /** 独立的快捷回复条（另一个 WindowManager 窗口，不与小窗共用） */
    private var replyWindow: View? = null
    private var replyInput: EditText? = null
    /** 条身与发送键：换主题时用它俩就地重绘，不必重开通话 */
    private var replyBar: LinearLayout? = null
    private var replySend: Button? = null
    private var replyMic: Button? = null
    private var replyHold: Button? = null
    private var replyClose: Button? = null
    // 实时识别先预览，最终结果交网页纠错。无系统服务时使用网页配置的录音识别。
    private var liveSpeech: SpeechRecognizer? = null
    private var draftBefore = ""
    private var preferRecorder = false
    private fun stopLive() {
        main.removeCallbacks(speechTimeout)
        val session = liveSpeech ?: return
        liveSpeech = null
        replyHold?.text = "按住说话"
        runCatching { session.destroy() }
        replyInput?.isEnabled = true
        replyMic?.alpha = 1f
    }

    private fun startLive(): Boolean {
        if (preferRecorder) return false
        val session = runCatching {
            when {
                Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(this) -> SpeechRecognizer.createOnDeviceSpeechRecognizer(this)
                SpeechRecognizer.isRecognitionAvailable(this) -> SpeechRecognizer.createSpeechRecognizer(this)
                else -> null
            }
        }.getOrNull() ?: return false
        liveSpeech = session
        return runCatching {
            session.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) = Unit
                override fun onBeginningOfSpeech() = Unit
                override fun onRmsChanged(rmsdB: Float) = Unit
                override fun onBufferReceived(buffer: ByteArray?) = Unit
                override fun onEndOfSpeech() = Unit
                override fun onEvent(eventType: Int, params: Bundle?) = Unit
                private fun preview(data: Bundle?) {
                    if (session !== liveSpeech) return
                    val words = data?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                    if (words.isNotEmpty()) replyInput?.apply { setText(draftBefore + words); setSelection(length()) }
                }
                override fun onPartialResults(partialResults: Bundle?) = preview(partialResults)
                override fun onResults(results: Bundle?) {
                    if (session !== liveSpeech) return
                    val finalText = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                    stopLive()
                    replyInput?.setText(draftBefore)
                    if (finalText.isBlank()) { toast("没听清，请重试"); return }
                    micId = java.util.UUID.randomUUID().toString()
                    replyHold?.text = "识别中…"
                    micAwaitReply = true
                    ShellBus.dispatchOverlayEvent("dictate", JSONObject().put("recordingId", micId)
                        .put("transcript", finalText).put("callId", currentCallId))
                    main.postDelayed(micReplyTimeout, 15000L)
                }
                override fun onError(error: Int) {
                    if (session !== liveSpeech) return
                    stopLive()
                    replyInput?.setText(draftBefore)
                    preferRecorder = error != SpeechRecognizer.ERROR_NO_MATCH && error != SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                    toast(if (preferRecorder) "实时识别不可用，再按住可录音转写" else "没听清，请重试")
                }
            })
            replyInput?.isEnabled = false
            replyMic?.alpha = .55f
            main.postDelayed(speechTimeout, 60000L)
            session.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, java.util.Locale.getDefault().toLanguageTag())
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            })
            true
        }.getOrElse { stopLive(); false }
    }
    private val micRecorder by lazy { HoldRecorder(this, main) }
    private var micId = ""
    /** 已把音频交给网页、等它转写回填中（期间不接新的一次录音） */
    private var micAwaitReply = false
    private var micPressedAt = 0L
    /** 回复条自己的位置（可拖动），与通话小窗各记各的 */
    private var replyBarX = 0
    private var replyBarY = 0

    private var shotPendingAt = 0L
    private var widthPx = 0
    private var heightPx = 0
    private var posX = 0
    private var posY = 0

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun lineIcon(resourceId: Int): Drawable? = runCatching {
        androidx.core.content.ContextCompat.getDrawable(this, resourceId)?.mutate()
    }.getOrNull()

    private fun clampGeometry() {
        val screenW = resources.displayMetrics.widthPixels
        val screenH = resources.displayMetrics.heightPixels
        val minW = dp(MIN_W_DP)
        val minH = dp(MIN_H_DP)
        val maxW = maxOf(minW, minOf(dp(MAX_W_DP), screenW - dp(EDGE_DP) * 2))
        val maxH = maxOf(minH, minOf(dp(MAX_H_DP), screenH - dp(EDGE_DP) * 2))
        widthPx = widthPx.coerceIn(minW, maxW)
        heightPx = heightPx.coerceIn(minH, maxH)
        posX = posX.coerceIn(dp(EDGE_DP), maxOf(dp(EDGE_DP), screenW - widthPx - dp(EDGE_DP)))
        posY = posY.coerceIn(dp(EDGE_DP), maxOf(dp(EDGE_DP), screenH - heightPx - dp(EDGE_DP)))
    }

    private fun loadGeometry() {
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val screenW = resources.displayMetrics.widthPixels
        val screenH = resources.displayMetrics.heightPixels
        val savedW = prefs.getInt("compact_v5_w", 0)
        val savedH = prefs.getInt("compact_v5_h", 0)
        val savedX = prefs.getInt("x", -1)
        val savedY = prefs.getInt("y", -1)
        widthPx = if (savedW > 0) savedW else dp(DEFAULT_W_DP)
        heightPx = if (savedH > 0) savedH else dp(DEFAULT_H_DP)
        posX = if (savedX >= 0) savedX else screenW - widthPx - dp(EDGE_DP)
        posY = if (savedY >= 0) savedY else screenH - heightPx - dp(260)
        clampGeometry()
    }

    private fun saveGeometry() {
        runCatching {
            getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putInt("compact_v5_w", widthPx).putInt("compact_v5_h", heightPx)
                .putInt("x", posX).putInt("y", posY)
                .apply()
        }
    }

    private fun buildLayoutParams(): WindowManager.LayoutParams {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else
            @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        val flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
            WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
        return WindowManager.LayoutParams(
            overlayWidth(), overlayHeight(), type, flags,
            android.graphics.PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = overlayX()
            y = posY
        }
    }

    private var collapsedOnLeft = false

    private fun overlayWidth() = if (collapsedToEdge) dp(if (captionPeeking) 156 else 34) else widthPx
    private fun overlayHeight() = if (collapsedToEdge) dp(74) else heightPx
    private fun overlayX() = if (!collapsedToEdge) posX else if (collapsedOnLeft) 0 else resources.displayMetrics.widthPixels - overlayWidth()

    private var card: FrameLayout? = null
    private var edgeTab: TextView? = null
    private var captionPeek: TextView? = null
    private var captionPeeking = false
    private val hideCaptionPeek = Runnable {
        captionPeeking = false
        captionPeek?.visibility = View.GONE
        edgeTab?.visibility = if (collapsedToEdge) View.VISIBLE else View.GONE
        applyLayoutParams()
    }

    private fun showCaptionPeek() {
        main.removeCallbacks(hideCaptionPeek)
        captionPeeking = collapsedToEdge && caption.isNotBlank()
        captionPeek?.apply {
            text = caption
            visibility = if (captionPeeking) View.VISIBLE else View.GONE
        }
        edgeTab?.visibility = if (collapsedToEdge && !captionPeeking) View.VISIBLE else View.GONE
        applyLayoutParams()
        if (captionPeeking) main.postDelayed(hideCaptionPeek, 5000)
    }

    private fun setEdgeCollapsed(collapsed: Boolean) {
        collapsedToEdge = collapsed
        captionPeeking = false
        main.removeCallbacks(hideCaptionPeek)
        captionPeek?.visibility = View.GONE
        clampGeometry()
        card?.visibility = if (collapsed) View.GONE else View.VISIBLE
        edgeTab?.apply {
            text = if (collapsedOnLeft) "›" else "‹"
            visibility = if (collapsed) View.VISIBLE else View.GONE
        }
        applyLayoutParams()
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        if (rootView == null) return
        clampGeometry()
        applyLayoutParams()
    }

    private fun applyLayoutParams() {
        val view = rootView ?: return
        val params = (view.layoutParams as? WindowManager.LayoutParams) ?: return
        params.width = overlayWidth()
        params.height = overlayHeight()
        params.x = overlayX()
        params.y = posY
        runCatching { windowManager.updateViewLayout(view, params) }
    }

    /**
     * 把浮窗挂到屏幕上。
     *
     * visible=false 时窗口建出来但先藏着——这是通话接通时的「预热」：此时 App 还在
     * 前台，启动前台服务不会被系统拒绝；等真正切到后台再 showOverlay(true) 亮出来。
     */
    private fun showOverlay(visible: Boolean = true) {
        if (!canDraw(this)) {
            // 没拿到浮窗权限：通知照常有（点它能回通话页），并告诉网页弹引导
            updateNotification()
            ShellBus.dispatchOverlayEvent("needPermission")
            return
        }
        overlayVisible = visible
        loadGeometry()
        main.post {
            if (rootView == null) {
                val layout = FrameLayout(this)
                card = FrameLayout(this).also {
                    buildContentView(it)
                    layout.addView(it, FrameLayout.LayoutParams(-1, -1))
                }
                edgeTab = TextView(this).apply {
                    contentDescription = "展开通话悬浮窗"
                    gravity = Gravity.CENTER
                    textSize = 26f
                    setTextColor(Color.WHITE)
                    background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(0xE820242C.toInt()) }
                    visibility = View.GONE
                    setOnClickListener { setEdgeCollapsed(false) }
                }
                layout.addView(edgeTab, FrameLayout.LayoutParams(-1, -1))
                captionPeek = TextView(this).apply {
                    setTextColor(Color.WHITE)
                    textSize = 12f
                    maxLines = 3
                    ellipsize = TextUtils.TruncateAt.END
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(dp(10), dp(6), dp(10), dp(6))
                    background = GradientDrawable().apply { cornerRadius = dp(20).toFloat(); setColor(0xE820242C.toInt()) }
                    visibility = View.GONE
                    contentDescription = "通话字幕，点击展开通话悬浮窗"
                    setOnClickListener { setEdgeCollapsed(false) }
                }
                layout.addView(captionPeek, FrameLayout.LayoutParams(-1, -1))
                // 只有真挂上窗口才算建好。
                // 之前是先赋值 rootView 再 addView，异常还被静默吞掉：一旦 addView
                // 失败，rootView 就非空而窗口并不存在，之后每次 show 都只是去改一个
                // 没挂上的 View 的可见性——浮窗永远不出现，且没有任何报错。
                val added = runCatching { windowManager.addView(layout, buildLayoutParams()) }
                if (added.isFailure) {
                    rootLayout = null
                    added.exceptionOrNull()?.let { recordError("addView", it) }
                    ShellBus.dispatchOverlayEvent("needPermission")
                    return@post
                }
                rootLayout = layout
                rootView = layout
            }
            setEdgeCollapsed(collapsedToEdge)
            renderOverlay()
            refreshAvatarAsync()
            // 用最新意图而不是本次调用的入参：窗口是异步建的，这期间
            // 可能又来了 show/hide，按最新意图决定可见性才不会错。
            rootView?.visibility = if (overlayVisible) View.VISIBLE else View.GONE
        }
        updateNotification()
    }

    /** 构建浮窗内容：底图 + 压暗遮罩 + 底部信息 + 右下缩放柄 + 长按弹出的回复框。 */
    private fun buildContentView(layout: FrameLayout) {
        layout.removeAllViews()
        layout.background = null
        layout.clipToOutline = false
        bgImage = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(0xFF444444.toInt()) }
            clipToOutline = true
        }
        layout.addView(bgImage, FrameLayout.LayoutParams(dp(40), dp(40), Gravity.CENTER_VERTICAL or Gravity.START).apply { leftMargin = dp(6) })
        val info = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, 0, 0, 0)
        }
        metaView = TextView(this).apply {
            setTextColor(Color.WHITE); textSize = 12f; maxLines = 1
            typeface = Typeface.create("sans-serif", Typeface.NORMAL)
            setPadding(0, 0, 0, 0)
            background = null
        }
        bubble = TextView(this).apply {
            text = caption.ifBlank { "通话中…" }
            setTextColor(Color.WHITE); textSize = 13f
            setPadding(dp(7), dp(6), dp(7), dp(6))
            gravity = Gravity.CENTER
            includeFontPadding = false
            maxLines = 12
            ellipsize = TextUtils.TruncateAt.END
            background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(0xB820242C.toInt()) }
        }
        metaView?.setShadowLayer(3f, 0f, 1f, Color.BLACK)
        metaView?.gravity = Gravity.CENTER
        info.addView(bubble, LinearLayout.LayoutParams(-1, -1))
        layout.addView(info, FrameLayout.LayoutParams(-1, -1).apply { leftMargin = dp(52); topMargin = dp(6); rightMargin = dp(6); bottomMargin = dp(6) })

        // 左上角「待发 N」角标。
        // 之前只有网页小窗有，切到原生浮窗后从回复条发的消息在排队时毫无提示，
        // 用户以为消息丢了。这里补齐，和网页小窗行为一致。
        badgeView = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 10f
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(7), dp(3), dp(7), dp(3))
            background = GradientDrawable().apply {
                cornerRadius = dp(9).toFloat()
                setColor(Color.parseColor("#CC000000"))
            }
            visibility = View.GONE
            isClickable = false
            isFocusable = false
        }
        layout.addView(badgeView, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.TOP or Gravity.START,
        ).apply {
            setMargins(dp(7), dp(7), 0, 0)
        })

        // 右下角缩放柄
        val handle = View(this).apply {
            background = GradientDrawable().apply {
                cornerRadius = dp(6).toFloat()
                setColor(Color.parseColor("#40FFFFFF"))
            }
        }
        layout.addView(handle, FrameLayout.LayoutParams(dp(20), dp(20), Gravity.BOTTOM or Gravity.END).apply {
            setMargins(0, 0, dp(5), dp(5))
        })
        attachResize(handle, layout)

        // 快捷回复条不放在小窗里，而是长按时另开一个独立的窄条窗口（见 openReplyBar）。
        // 原因：小窗最窄只有 88dp，塞一个输入框进去字都看不清；独立窗口还能
        // 单独申请输入焦点、唤起键盘，也能各自记忆拖到的位置。

        attachDrag(layout)
    }

    // ── 渲染 ──

    /**
     * 点浮窗 → 把小手机拉回前台并通知网页恢复全屏。
     * 「拉前台」只能原生做（网页改不了自己的前后台）；先派事件再拉起，
     * 页面收到事件时已在前台，切回全屏不会有延迟感。
     */
    private fun bringAppToFront() {
        ShellBus.dispatchOverlayEvent("restore", JSONObject().put("callId", currentCallId))
        runCatching {
            startActivity(
                Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            )
        }
    }

    /** 把 {{time}} 占位替换成原生计时，网页只需在 meta 里写 {{time}} */
    private fun renderMeta() {
        val total = currentElapsed()
        val minutes = total / 60
        val seconds = total % 60
        val stamp = "%02d:%02d".format(minutes, seconds)
        metaView?.text = stamp
    }

    private fun renderOverlay() {
        renderMeta()
        val bitmap = avatarBitmap
        if (bitmap != null) {
            bgImage?.setImageBitmap(bitmap)
        } else {
            bgImage?.setImageDrawable(null)

        }
    }

    /** 拉取头像（本地文件路径 / data: 内联 / http(s) 直链），失败退回纯色底。 */
    private fun refreshAvatarAsync() {
        val url = avatarUrl.trim()
        if (url.isEmpty() || url == lastAvatarUrl) return
        lastAvatarUrl = url
        // 本地文件与 data URL 都能立刻解出来，不必开线程
        if (url.startsWith("data:image/") || !url.startsWith("http")) {
            avatarBitmap = decodeLocalAvatar(url)
            main.post { renderOverlay() }
            return
        }
        Thread {
            val bitmap = runCatching {
                if (!url.startsWith("http://") && !url.startsWith("https://")) return@runCatching null
                val request = Request.Builder().url(url).build()
                avatarClient.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) return@runCatching null
                    val bytes = response.body?.bytes() ?: return@runCatching null
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                }
            }.getOrNull()
            if (bitmap != null) {
                avatarBitmap = bitmap
                main.post { renderOverlay() }
            }
        }.also { it.name = "call-overlay-avatar"; it.start() }
    }

    private fun decodeDataUrl(dataUrl: String): Bitmap? = runCatching {
        val comma = dataUrl.indexOf(',')
        if (comma < 0) return@runCatching null
        val header = dataUrl.substring(0, comma)
        if (!header.contains("base64", ignoreCase = true)) return@runCatching null
        val bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    }.getOrNull()

    /**
     * 解析本地头像：cacheDir 里的文件，或仍以 data URL 形式传进来的（老路径）。
     * 解码时按需降采样——浮窗最宽才 320dp，没必要为一个小窗解一张几千万像素的图。
     */
    private fun decodeLocalAvatar(pathOrDataUrl: String): Bitmap? = runCatching {
        if (pathOrDataUrl.startsWith("data:image/")) return@runCatching decodeDataUrl(pathOrDataUrl)
        val file = File(pathOrDataUrl)
        if (!file.exists()) return@runCatching null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(pathOrDataUrl, bounds)
        if (bounds.outWidth <= 0) return@runCatching null
        var sample = 1
        while (bounds.outWidth / sample > 1024) sample *= 2
        BitmapFactory.decodeFile(pathOrDataUrl, BitmapFactory.Options().apply { inSampleSize = sample })
    }.getOrNull()

    // ── 拖动 ──

    private fun attachDrag(layout: FrameLayout) {
        var downX = 0f
        var downY = 0f
        var originX = 0
        var originY = 0
        var moved = false
        var longPressFired = false
        var lastAvatarTapAt = 0L
        var lastTapX = 0f
        var lastTapY = 0f
        val longPressRunnable = Runnable {
            longPressFired = true
            openReplyBar()
        }
        layout.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    originX = posX
                    originY = posY
                    moved = false
                    longPressFired = false
                    main.postDelayed(longPressRunnable, 480)
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - downX
                    val dy = event.rawY - downY
                    if (!moved && Math.abs(dx) + Math.abs(dy) > dp(5)) {
                        moved = true
                        main.removeCallbacks(longPressRunnable)
                    }
                    if (moved) {
                        posX = originX + dx.toInt()
                        posY = originY + dy.toInt()
                        clampGeometry()
                        applyLayoutParams()
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    main.removeCallbacks(longPressRunnable)
                    if (event.actionMasked == MotionEvent.ACTION_UP) {
                        if (moved) {
                            saveGeometry()
                            val dx = event.rawX - downX
                            val screenW = resources.displayMetrics.widthPixels
                            val nearLeft = dx < -dp(5) && posX <= dp(EDGE_DP + 10)
                            val nearRight = dx > dp(5) && posX + widthPx >= screenW - dp(EDGE_DP + 10)
                            if (!longPressFired && (nearLeft || nearRight)) {
                                collapsedOnLeft = nearLeft
                                setEdgeCollapsed(true)
                            }
                        } else if (!longPressFired) {
                            val localX = event.rawX - originX
                            val localY = event.rawY - originY
                            val avatarHit = localX in 0f..dp(52).toFloat()
                                && localY in 0f..heightPx.toFloat()
                            val now = android.os.SystemClock.elapsedRealtime()
                            val isDoubleAvatarTap = avatarHit && lastAvatarTapAt > 0L && now - lastAvatarTapAt <= 380L
                                && kotlin.math.abs(event.rawX - lastTapX) <= dp(40)
                                && kotlin.math.abs(event.rawY - lastTapY) <= dp(40)
                            if (isDoubleAvatarTap) {
                                lastAvatarTapAt = 0L
                                if (currentCallId.isBlank() || !ShellBus.isWebAlive()) toast("通话页面不可用，未发送")
                                else if (shotPendingAt > 0L && now - shotPendingAt < 30000L) toast("正在处理截图，请稍候")
                                else {
                                    shotPendingAt = now
                                    toast("正在截图…")
                                    ShellBus.dispatchOverlayEvent("callShot", JSONObject()
                                        .put("callId", currentCallId).put("text", System.currentTimeMillis().toString()))
                                }
                            } else {
                                lastAvatarTapAt = if (avatarHit) now else 0L
                                lastTapX = event.rawX
                                lastTapY = event.rawY
                                if (!avatarHit) bringAppToFront()
                            }
                        }
                    }
                    true
                }
                else -> false
            }
        }
    }

    /** 右下角拖拽缩放：同步改窗口尺寸与位置基准。 */
    private fun attachResize(handle: View, layout: FrameLayout) {
        var downX = 0f
        var downY = 0f
        var originW = 0
        var originH = 0
        handle.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    originW = widthPx
                    originH = heightPx
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    widthPx = originW + (event.rawX - downX).toInt()
                    heightPx = originH + (event.rawY - downY).toInt()
                    clampGeometry()
                    applyLayoutParams()
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    saveGeometry()
                    true
                }
                else -> false
            }
        }
    }

    // ── 快捷回复（独立窄条窗口，可拖动） ──

    /**
     * 长按浮窗时弹出：一个独立的输入条，发完自动收起。
     *
     * 单独开窗口而不是塞进小窗，是为了四件事：
     * 1. 小窗最窄只有 88dp，输入框塞进去字看不见；
     * 2. 独立窗口可以申请输入焦点并唤起键盘（小窗是 FLAG_NOT_FOCUSABLE）；
     * 3. 只占一条宽度，不遮挡用户正在看的别的内容；
     * 4. 可以自己记住被拖到的位置，和通话小窗互不干扰。
     */
    private fun openReplyBar() {
        val existing = replyWindow
        if (existing != null) {
            existing.visibility = View.VISIBLE
            if (replyInput?.visibility == View.VISIBLE) {
                replyInput?.requestFocus()
                showIme(replyInput)
            }
            return
        }

        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val barHeight = dp(58)
        val screenH = resources.displayMetrics.heightPixels
        val screenW = resources.displayMetrics.widthPixels
        replyBarX = 0
        replyBarY = prefs.getInt("reply_y", screenH - barHeight - dp(90))

        val theme = ReplyTheme.fromJson(currentThemeJson(this))

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            // 底色由 paintReplyTheme 按当前配色刷上，这里不写死，免得第一帧闪默认色
            setPadding(dp(10), dp(4), dp(6), dp(4))
        }
        replyInput = EditText(this).apply {
            hint = "说点什么…"
            textSize = 14f
            setSingleLine(true)
            setPadding(dp(2), 0, dp(6), 0)
            background = null
            imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_SEND
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == android.view.inputmethod.EditorInfo.IME_ACTION_SEND) {
                    submitReply()
                    true
                } else false
            }
        }
        val send = Button(this).apply {
            text = ""
            contentDescription = "发送"
            minWidth = 0
            setPadding(dp(8), dp(6), dp(8), dp(6))
            background = null
            setCompoundDrawablesWithIntrinsicBounds(null, null, lineIcon(R.drawable.call_reply_send), null)
            setOnClickListener { submitReply() }
        }
        // 「按住说话」：浮窗被拖到别处时懒得打字，按住说、松手交给网页转写。
        // 用触摸事件而不是点击事件：ACTION_DOWN 开始录音、ACTION_UP 停下并把音频上行。
        val mic = Button(this).apply {
            text = ""
            contentDescription = "切换语音输入"
            textSize = 18f
            minWidth = 0
            setPadding(dp(8), dp(6), dp(8), dp(6))
            background = null
            setCompoundDrawablesWithIntrinsicBounds(lineIcon(R.drawable.call_reply_mic), null, null, null)
        }
        val hold = Button(this).apply {
            visibility = View.GONE
            text = "按住说话"
            textSize = 16f
            minWidth = 0
            setPadding(0,0,0,0)
            typeface = Typeface.DEFAULT_BOLD
            background = GradientDrawable().apply { cornerRadius = dp(10).toFloat(); setColor(0x26808080) }
            setOnTouchListener { _, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        startOverlayDictation()
                        true
                    }
                    MotionEvent.ACTION_UP -> {
                        endOverlayDictation()
                        true
                    }
                    MotionEvent.ACTION_CANCEL -> {
                        cancelOverlayDictation()
                        true
                    }
                    else -> false
                }
            }
        }
        // 回复条只留「按住说话」「发送」「收起」。
        // 原先还有个「回到通话」——用户反馈条上不要它：想回全屏直接轻点浮窗即可，
        // 一条窄条上挤太多按钮反而容易点错。
        val close = Button(this).apply {
            text = ""
            contentDescription = "收起"
            minWidth = 0
            background = null
            setCompoundDrawablesWithIntrinsicBounds(null, null, lineIcon(R.drawable.call_reply_collapse), null)
            setOnClickListener { removeReplyBar() }
        }
        bar.addView(replyInput, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        bar.addView(hold, LinearLayout.LayoutParams(0, dp(46), 1f))
        replyHold = hold
        fun setVoiceMode(voice: Boolean) {
            val input = replyInput ?: return
            if (voice && input.hasFocus()) {
                (getSystemService(Context.INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager).hideSoftInputFromWindow(input.windowToken, 0)
                input.clearFocus()
            }
            hold.visibility = if (voice) View.VISIBLE else View.GONE
            input.visibility = if (voice) View.GONE else View.VISIBLE
            send.visibility = input.visibility
            mic.contentDescription = if (voice) "切换文字输入" else "切换语音输入"
            mic.text = if (voice) "⌨" else ""
            mic.setCompoundDrawablesWithIntrinsicBounds(if (voice) null else lineIcon(R.drawable.call_reply_mic), null, null, null)
            if (!voice) { input.requestFocus(); showIme(input) }
        }
        setVoiceMode(true)
        mic.setOnClickListener {
            if (liveSpeech != null || micRecorder.active || micAwaitReply) return@setOnClickListener
            setVoiceMode(hold.visibility != View.VISIBLE)
        }
        bar.addView(mic, LinearLayout.LayoutParams(dp(42), dp(42)))
        bar.addView(send, LinearLayout.LayoutParams(dp(40), dp(40)).apply { marginStart = dp(4) })
        bar.addView(close, LinearLayout.LayoutParams(dp(40), dp(40)))
        replyBar = bar
        replySend = send
        replyMic = mic
        replyClose = close
        paintReplyTheme(theme)

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else
            @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        // 要能打字，就不能带 FLAG_NOT_FOCUSABLE；
        // 带 FLAG_NOT_TOUCH_MODAL 则点到条外不会传给本窗口，别处照常可点。
        val params = WindowManager.LayoutParams(
            screenW - dp(16),
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            android.graphics.PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            x = replyBarX
            y = replyBarY
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE or
                WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
        }

        // 拖动：按住条身移动。返回 false 让子控件（输入框/按钮）照常拿到事件，
        // 否则输入框没法选中文字、移动光标。
        var barDownX = 0f
        var barDownY = 0f
        var barOriginY = 0
        var barMoved = false
        bar.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    barDownX = event.rawX
                    barDownY = event.rawY
                    barOriginY = replyBarY
                    barMoved = false
                    false
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - barDownX
                    val dy = event.rawY - barDownY
                    if (!barMoved && Math.abs(dx) + Math.abs(dy) > dp(5)) barMoved = true
                    if (barMoved) {
                        replyBarX = 0
                        replyBarY = (barOriginY + dy.toInt()).coerceIn(0, maxOf(0, screenH - barHeight))
                        params.x = replyBarX
                        params.y = replyBarY
                        runCatching { windowManager.updateViewLayout(bar, params) }
                    }
                    barMoved
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (barMoved) {
                        runCatching {
                            prefs.edit().putInt("reply_x", replyBarX).putInt("reply_y", replyBarY).apply()
                        }
                    }
                    barMoved
                }
                else -> false
            }
        }

        main.post {
            runCatching {
                windowManager.addView(bar, params)
                replyWindow = bar
            }
        }
    }

    /** 更新「待发 N」角标；count <= 0 时隐藏。非主线程调用会自行切回主线程。 */
    private fun applyPendingCount(count: Int) {
        main.post {
            val badge = badgeView ?: return@post
            if (count <= 0) {
                badge.visibility = View.GONE
            } else {
                badge.text = "待发 $count"
                badge.visibility = View.VISIBLE
            }
        }
    }

    /** 移除回复条（隐藏并释放窗口） */
    private fun removeReplyBar() {
        val view = replyWindow ?: return
        replyWindow = null
        replyInput = null
        replyBar = null
        replySend = null
        replyMic = null
        replyHold = null
        replyClose = null
        // 条没了就别让麦克风还开着
        finishOverlayDictation()
        main.post { runCatching { windowManager.removeView(view) } }
    }

    /** 给回复条刷上主题色。换主题时也会调它，所以分出来单独一个方法。 */
    private fun paintReplyTheme(theme: ReplyTheme) {
        val bar = replyBar ?: return
        bar.background = GradientDrawable().apply {
            cornerRadius = dp(16).toFloat()
            setColor(theme.bar)
        }
        bar.elevation = dp(6).toFloat()
        replyInput?.setTextColor(theme.text)
        replyInput?.setHintTextColor(theme.hint)
        replySend?.setTextColor(theme.sendText)
        replySend?.background = GradientDrawable().apply {
            cornerRadius = dp(8).toFloat()
            setColor(theme.accent)
        }
        // 按字段上色，别按 child 下标——加/减按钮时下标会错位
        replyHold?.setTextColor(theme.text)
        replyMic?.setTextColor(theme.text)
        replyMic?.background = null
        replyMic?.compoundDrawableTintList = android.content.res.ColorStateList.valueOf(theme.text)
        replySend?.compoundDrawableTintList = android.content.res.ColorStateList.valueOf(theme.text)
        replyClose?.setTextColor(theme.muted)
        replyClose?.background = null
        replyClose?.compoundDrawableTintList = android.content.res.ColorStateList.valueOf(theme.muted)
    }

    /** 配色变了：已弹出的回复条就地重绘（网页侧调完立刻能看到效果）。 */
    private fun applyThemeJson(json: String) {
        val theme = ReplyTheme.fromJson(json)
        main.post { paintReplyTheme(theme) }
    }

    private fun showIme(target: EditText?) {
        val view = target ?: return
        runCatching {
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager
            imm.showSoftInput(view, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT)
        }
    }

    /** 发送后自动收起输入条——用户要的就是「发完就消失，不占屏幕」。 */
    private fun submitReply() {
        if (liveSpeech != null || micRecorder.active || micAwaitReply) return
        val text = replyInput?.text?.toString()?.trim().orEmpty()
        if (text.isEmpty()) return
        // 送给网页，按「用户发言」走一趟正常对话轮（会落聊天记录、触发角色回复）
        ShellBus.dispatchOverlayEvent("reply", JSONObject().put("text", text).put("callId", currentCallId))
        removeReplyBar()
    }

    private fun toast(message: String) {
        main.post {
            runCatching { Toast.makeText(this@CallOverlayService, message, Toast.LENGTH_SHORT).show() }
        }
    }

    /** 兜底：网页那边（网络断、密钥不对、没配识别方案）一直不回填，超时后把按钮复位 */
    private val micReplyTimeout = Runnable {
        if (!micAwaitReply) return@Runnable
        finishOverlayDictation()
        replyHold?.text = "按住说话"
        toast("识别没成功，再说一次")
    }

    private fun startOverlayDictation() {
        if (liveSpeech != null || micRecorder.active || micAwaitReply) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            toast("还没允许麦克风：回 App 里允许一次再按住说")
            ShellBus.dispatchOverlayEvent("needPermission")
            return
        }
        draftBefore = replyInput?.text?.toString().orEmpty()
        if (startLive()) { replyHold?.text = "松开发送"; return }
        // 转写要靠网页里配置的识别方案，网页不在就录了也没人转
        if (!ShellBus.isWebAlive()) {
            toast("网页没在运行，识别不了，先打字吧")
            return
        }
        val error = micRecorder.start(60_000L) { reason ->
            replyHold?.text = "按住说话"
            toast(reason)
        }
        if (error != null) { toast(error); return }
        micPressedAt = android.os.SystemClock.elapsedRealtime()
        replyHold?.text = "松开发送"
    }

    /** 松手：太短的当误触丢掉，够长的停下，把音频交给网页转写。 */
    private fun endOverlayDictation() {
        liveSpeech?.let { session ->
            main.removeCallbacks(speechTimeout)
            main.postDelayed(speechTimeout, 4500L)
            runCatching { session.stopListening() }.onFailure { stopLive() }
            return
        }
        if (!micRecorder.active) return
        if (android.os.SystemClock.elapsedRealtime() - micPressedAt < 400L) {
            finishOverlayDictation()
            toast("说话太短，按住多说一会儿")
            return
        }
        replyHold?.text = "识别中…"
        val bytes = micRecorder.finish(true)
        if (bytes == null || bytes.isEmpty()) {
            replyHold?.text = "按住说话"
            toast("没录到声音，再说一次")
            return
        }
        micId = java.util.UUID.randomUUID().toString()
        micAwaitReply = true
        // 音频走 ShellBus 事件上行：网页收到后按「语音转文字」绑定识别，
        // 再用 AndroidShell.setOverlayReplyDraft 把文字回填到输入框。
        ShellBus.dispatchOverlayEvent(
            "dictate",
            JSONObject()
                .put("recordingId", micId)
                .put("audio", Base64.encodeToString(bytes, Base64.NO_WRAP))
                .put("mime", "audio/mp4")
                .put("callId", currentCallId),
        )
        main.postDelayed(micReplyTimeout, 180_000L)
    }

    /** 拖动条身等打断场景：直接取消，不留 toast。 */
    private fun cancelOverlayDictation() = finishOverlayDictation()

    private fun finishOverlayDictation() {
        if (liveSpeech != null) replyInput?.setText(draftBefore)
        stopLive()
        if (micAwaitReply) ShellBus.dispatchOverlayEvent("cancelDictate",
            JSONObject().put("recordingId", micId).put("callId", currentCallId))
        micAwaitReply = false
        main.removeCallbacks(micReplyTimeout)
        micRecorder.finish(false)
        replyHold?.text = "按住说话"
    }

    /** 网页纠错完成后追加识别结果并发送。 */
    private fun applyReplyDraft(text: String) {
        micAwaitReply = false
        main.removeCallbacks(micReplyTimeout)
        replyHold?.text = "按住说话"
        val input = replyInput ?: return
        val clean = text.trim()
        if (clean.isEmpty()) {
            // 空串有两种来路：真没听清，或者网页那边根本没配「语音转文字」
            toast("没识别出文字，检查「语音转文字」绑定后再说一次")
            return
        }
        ShellBus.dispatchOverlayEvent("reply", JSONObject().put("text", clean).put("callId", currentCallId))
        if (input.text.isNullOrBlank()) removeReplyBar()
    }
}
