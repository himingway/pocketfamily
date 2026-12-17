package com.pocketfamily.nativeapp

import android.app.Activity
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.webrtc.SurfaceViewRenderer
import kotlin.math.roundToInt

/**
 * The media stage is never reparented. Fullscreen and orientation changes only alter its
 * bounds and the visibility of siblings. The preview controller continues to own one peer.
 */
internal class FamilyHomeView(
    private val activity: Activity,
    watch: () -> Unit,
    expand: () -> Unit,
    collapse: () -> Unit,
    rotate: () -> Unit,
) {
    enum class Tone { PRIMARY, SECONDARY, DANGER, ON_VIDEO }

    val root = FrameLayout(activity).apply { setBackgroundColor(PAPER) }
    private val column = vertical()
    private val brand = LinearLayout(activity).apply { gravity = Gravity.CENTER_VERTICAL }
    private val panes = LinearLayout(activity)
    private val hero = vertical()
    private val media = FrameLayout(activity).apply { tag = "native_pocket_stage" }
    private val watchActions = LinearLayout(activity).apply { gravity = Gravity.CENTER_VERTICAL }
    private val scroll = ScrollView(activity).apply {
        isFillViewport = true
        overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
    }
    val details = vertical()
    private val art = PocketBackdrop(activity)
    private val placeholder = vertical().apply { gravity = Gravity.CENTER_VERTICAL }
    private val liveBadge = title("家庭直播", 12f, LIME)
    val surface = SurfaceViewRenderer(activity).apply {
        tag = "native_pocket_surface"
        visibility = View.GONE
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }
    val status = copy("", 14f, WHITE).apply {
        tag = "native_pocket_status"
        setPadding(dp(12), dp(7), dp(12), dp(7))
        background = shape(VIDEO_CHIP, 14)
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = View.GONE
    }
    val watchButton = makeButton("观看 Pocket 4", Tone.PRIMARY, watch)
    private val expandButton = makeButton("全屏", Tone.ON_VIDEO, expand).apply {
        contentDescription = "全屏观看 Pocket 4"
    }
    private val fullscreenControls = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        visibility = View.GONE
    }
    private val rotateButton = makeButton("横屏", Tone.ON_VIDEO, rotate).apply {
        contentDescription = "切换为横屏观看"
    }
    private val exitButton = makeButton("退出全屏", Tone.ON_VIDEO, collapse).apply {
        contentDescription = "退出 Pocket 4 全屏"
    }
    var expanded = false
        private set
    private var paired = false
    private var requested = false

    init {
        root.addView(column, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        column.addView(brand, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        val mark = title("PF", 14f, LIME).apply {
            gravity = Gravity.CENTER
            background = shape(SPRUCE, 13)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        brand.addView(mark, LinearLayout.LayoutParams(dp(42), dp(42)))
        val wordmark = vertical()
        wordmark.addView(title("PocketFamily", 24f, INK))
        wordmark.addView(copy("家庭频道", 13f, MUTED))
        brand.addView(wordmark, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginStart = dp(12) })
        column.addView(panes, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))

        hero.tag = "native_pocket_card"
        hero.addView(media, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        media.addView(art, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        placeholder.addView(title("Pocket 4", 31f, WHITE))
        placeholder.addView(copy("打开即可看实时画面", 14f, VIDEO_MUTED))
        media.addView(placeholder, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER_VERTICAL).apply {
            marginStart = dp(19)
            marginEnd = dp(12)
            topMargin = dp(12)
        })
        // AT_MOST specs let SurfaceViewRenderer's ASPECT_FIT measure from the video itself.
        // MATCH_PARENT would force an exact aspect ratio and libwebrtc would crop to fill it.
        media.addView(surface, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        liveBadge.apply {
            setPadding(dp(10), dp(6), dp(10), dp(6))
            background = shape(VIDEO_CHIP, 14)
        }
        media.addView(liveBadge, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.START))
        media.addView(status, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL))
        fullscreenControls.addView(rotateButton, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        fullscreenControls.addView(exitButton, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
            marginStart = dp(8)
        })
        media.addView(fullscreenControls, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.END))
        hero.addView(watchActions, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        watchActions.setPadding(dp(14), dp(3), dp(14), dp(13))
        watchActions.addView(watchButton, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        watchActions.addView(expandButton, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
            marginStart = dp(8)
        })
        panes.addView(hero)
        scroll.addView(details, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        panes.addView(scroll)
        updateState()
    }

    fun updatePairing(isPaired: Boolean) {
        if (paired == isPaired) return
        paired = isPaired
        updateState()
    }

    fun updateWatching(isRequested: Boolean) {
        requested = isRequested
        if (!expanded) expandButton.visibility = if (requested) View.VISIBLE else View.GONE
        placeholder.visibility = if (requested) View.GONE else View.VISIBLE
        art.visibility = placeholder.visibility
        media.setBackgroundColor(if (requested) Color.BLACK else Color.TRANSPARENT)
    }

    fun setExpanded(next: Boolean) {
        if (expanded == next) return
        val moveFocus = if (next) expandButton.hasFocus() else (exitButton.hasFocus() || rotateButton.hasFocus())
        expanded = next
        media.accessibilityPaneTitle = if (next) "Pocket 4 全屏" else null
        updateState()
        if (moveFocus) {
            if (next) exitButton.requestFocus()
            else if (requested) expandButton.requestFocus()
            else watchButton.requestFocus()
        }
        root.requestApplyInsets()
    }

    fun reflow(config: Configuration = activity.resources.configuration) {
        val wide = config.orientation == Configuration.ORIENTATION_LANDSCAPE
        rotateButton.text = if (wide) "竖屏" else "横屏"
        rotateButton.contentDescription = if (wide) "切换为竖屏观看" else "切换为横屏观看"
        panes.orientation = if (wide && paired && !expanded) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
        val inlineHeight = (config.screenHeightDp * .35f).roundToInt().coerceIn(142, 270)
        hero.layoutParams = when {
            expanded -> LinearLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT)
            panes.orientation == LinearLayout.HORIZONTAL -> LinearLayout.LayoutParams(0, MATCH_PARENT, 1.18f)
            else -> LinearLayout.LayoutParams(MATCH_PARENT, dp(inlineHeight))
        }
        scroll.layoutParams = when {
            panes.orientation == LinearLayout.HORIZONTAL -> LinearLayout.LayoutParams(0, MATCH_PARENT, 1f).apply {
                marginStart = dp(14)
            }
            else -> LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f).apply {
                topMargin = if (paired) dp(14) else 0
            }
        }
        column.requestLayout()
    }

    fun applyInsets(insets: WindowInsets) {
        if (Build.VERSION.SDK_INT >= 30) {
            val safe = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            val ime = insets.getInsets(WindowInsets.Type.ime())
            pad(safe.left, safe.top, safe.right, maxOf(safe.bottom, ime.bottom))
        } else {
            @Suppress("DEPRECATION")
            pad(insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
        }
    }

    private fun pad(left: Int, top: Int, right: Int, bottom: Int) {
        // Place the entire stage inside the system bars/gesture and cutout safe area,
        // not just the Exit button. The root still paints black behind the system bars.
        if (expanded) column.setPadding(left, top, right, bottom)
        else column.setPadding(left + dp(18), top + dp(12), right + dp(18), bottom + dp(12))
        val live = liveBadge.layoutParams as FrameLayout.LayoutParams
        live.marginStart = dp(14)
        live.topMargin = dp(11)
        liveBadge.layoutParams = live
        val controls = fullscreenControls.layoutParams as FrameLayout.LayoutParams
        controls.marginEnd = dp(12)
        controls.topMargin = dp(8)
        fullscreenControls.layoutParams = controls
        val info = status.layoutParams as FrameLayout.LayoutParams
        info.marginStart = dp(12)
        info.marginEnd = dp(12)
        info.bottomMargin = dp(8)
        status.layoutParams = info
    }

    private fun updateState() {
        brand.visibility = if (expanded) View.GONE else View.VISIBLE
        watchActions.visibility = if (expanded) View.GONE else View.VISIBLE
        expandButton.visibility = if (requested && !expanded) View.VISIBLE else View.GONE
        fullscreenControls.visibility = if (expanded) View.VISIBLE else View.GONE
        hero.visibility = if (paired || expanded) View.VISIBLE else View.GONE
        scroll.visibility = if (expanded) View.GONE else View.VISIBLE
        brand.setPadding(0, 0, 0, dp(13))
        root.setBackgroundColor(if (expanded) Color.BLACK else PAPER)
        hero.background = shape(if (expanded) Color.BLACK else SPRUCE, if (expanded) 0 else 21)
        hero.clipToOutline = !expanded
        reflow()
        val insets = root.rootWindowInsets
        if (insets != null) applyInsets(insets) else pad(0, 0, 0, 0)
    }

    fun card(headingText: String): LinearLayout = vertical().apply {
        background = shape(WHITE, 19, LINE)
        setPadding(dp(16), dp(14), dp(16), dp(14))
        val heading = title(headingText, 20f, INK).apply { isAccessibilityHeading = true }
        addView(heading, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    fun vertical(): LinearLayout = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

    fun copy(text: String, size: Float = 15f, color: Int = MUTED): TextView =
        TextView(activity).apply {
            this.text = text
            textSize = size
            setTextColor(color)
            setLineSpacing(dp(2).toFloat(), 1f)
        }

    private fun title(text: String, size: Float, color: Int): TextView =
        copy(text, size, color).apply { typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL) }

    fun field(): EditText = EditText(activity).apply {
        setTextColor(INK)
        setHintTextColor(MUTED)
        textSize = 16f
        minHeight = dp(50)
        setPadding(dp(13), dp(8), dp(13), dp(8))
        background = shape(PAPER, 12, LINE)
    }

    fun space(parent: LinearLayout, view: View, above: Int = 8) {
        parent.addView(view, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(above) })
    }

    fun makeButton(caption: String, tone: Tone, action: () -> Unit): Button {
        val (fill, text, stroke) = when (tone) {
            Tone.PRIMARY -> Triple(LIME, INK, null)
            Tone.SECONDARY -> Triple(SOFT, INK, LINE)
            Tone.DANGER -> Triple(BLUSH, ALERT, null)
            Tone.ON_VIDEO -> Triple(VIDEO_CHIP, WHITE, VIDEO_LINE)
        }
        val states = arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf(android.R.attr.state_selected), intArrayOf())
        val fillStates = ColorStateList(states, intArrayOf(
            if (tone == Tone.ON_VIDEO) VIDEO_CHIP else DISABLED, if (tone == Tone.SECONDARY) LIME else fill, fill,
        ))
        val textStates = ColorStateList(states, intArrayOf(
            if (tone == Tone.ON_VIDEO) VIDEO_MUTED else MUTED, text, text,
        ))
        return Button(activity).apply {
            this.text = caption
            isAllCaps = false
            textSize = 16f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(textStates)
            minHeight = dp(48)
            minimumHeight = dp(48)
            minimumWidth = dp(48)
            setPadding(dp(14), dp(8), dp(14), dp(8))
            stateListAnimator = null
            val content = shape(fill, 13, stroke).apply { setColor(fillStates) }
            background = RippleDrawable(ColorStateList.valueOf(if (tone == Tone.ON_VIDEO) 0x30FFFFFF else 0x3013352A),
                content, shape(WHITE, 13))
            setOnClickListener { action() }
        }
    }

    private fun shape(color: Int, radius: Int, stroke: Int? = null) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
        stroke?.let { setStroke(dp(1), it) }
    }

    fun dp(value: Int): Int = (value * activity.resources.displayMetrics.density).roundToInt()

    private class PocketBackdrop(context: Activity) : View(context) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
        private val path = Path()

        override fun onDraw(canvas: Canvas) {
            val w = width.toFloat()
            val h = height.toFloat()
            paint.color = 0x4657987D
            paint.strokeWidth = resources.displayMetrics.density
            for (i in 0..6) {
                val step = i * h * .14f
                path.reset()
                path.moveTo(.45f * w, h + step)
                path.cubicTo(.59f * w, h * .25f + step, .79f * w, -h * .16f + step, 1.04f * w, -h * .32f + step)
                canvas.drawPath(path, paint)
            }
        }
    }

    private companion object {
        const val PAPER = 0xFFF5F2E9.toInt()
        const val WHITE = 0xFFFCFBF7.toInt()
        const val INK = 0xFF132C25.toInt()
        const val MUTED = 0xFF4F6259.toInt()
        const val LINE = 0xFFDDE5DB.toInt()
        const val SOFT = 0xFFE9EEE5.toInt()
        const val DISABLED = 0xFFE2E7DE.toInt()
        const val SPRUCE = 0xFF102D25.toInt()
        const val LIME = 0xFFD3ED86.toInt()
        const val VIDEO_CHIP = 0xE2153228.toInt()
        const val VIDEO_LINE = 0xFF527063.toInt()
        const val VIDEO_MUTED = 0xFFBFD2C8.toInt()
        const val BLUSH = 0xFFF8E5DF.toInt()
        const val ALERT = 0xFF8F3D30.toInt()
    }
}
