package com.qybaihe.botark

import com.qybaihe.botark.model.CreateRoomRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UiTextTest {

    private fun ja(zh: String): String = UiText.tr(zh, isJapanese = true)
    private fun ko(zh: String): String = UiText.tr(zh, AppLanguage.KO)
    private fun en(zh: String): String = UiText.tr(zh, AppLanguage.EN)

    @Test
    fun roomMemberCountRulesPreferSpecificPatternsOverGenericFallback() {
        // RoomsScreen.kt:477 — running room subtitle
        assertEquals("第 2/5 ラウンド · 3 名のメンバー", ja("第 2/5 轮 · 3 位成员"))
        // RoomsScreen.kt:479 — connected host subtitle
        assertEquals("MacBook Pro · 4 名のメンバー", ja("MacBook Pro · 4 位成员"))
        // RoomsScreen.kt:480 — offline room subtitle
        assertEquals("オフライン · 3 名のメンバー", ja("离线 · 3 位成员"))
        // RoomsScreen.kt:1209 — member picker label
        assertEquals(
            "2〜6 名のメンバーを選択",
            ja("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员")
        )
        // BotArkViewModel.kt:173 — dynamic range validation + plain-map entry
        assertEquals("2〜4 名のメンバーを選択してください", ja("请选择 2–4 位成员"))
        assertEquals("2〜6名のメンバーを選択してください", ja("请选择 2–6 位成员"))
        // RoomsScreen.kt:362 — generic count fallback still applies
        assertEquals("3 名のメンバー", ja("3 位成员"))
    }

    @Test
    fun decisionInboxAndApprovalStringsTranslateToJapanese() {
        assertEquals("判断インボックス", ja("决策收件箱"))
        assertEquals("未処理の判断はありません", ja("暂无待处理决策"))
        assertEquals("すでに処理済みです", ja("已被处理"))
        assertEquals("期限切れです", ja("已过期"))
        assertEquals("たった今", ja("刚刚"))
        assertEquals("5 分前", ja("5 分钟前"))
        assertEquals("2 時間前", ja("2 小时前"))
        assertEquals("1 日前", ja("1 天前"))
        assertEquals("1回だけ許可", ja("允许一次"))
        assertEquals("今回のタスクでは許可", ja("本次任务允许"))
        assertEquals("常に許可", ja("始终允许"))
        assertEquals("常に拒否", ja("始终拒绝"))
        assertEquals("確認", ja("確認"))
        assertEquals("判断の送信に失敗（HTTP 500）", ja("决策提交失败（HTTP 500）"))
        assertEquals("処理済み · 1回だけ許可", ja("已处理 · 1回だけ許可"))
    }

    @Test
    fun nonJapaneseLocaleKeepsChineseSource() {
        assertEquals("离线 · 3 位成员", UiText.tr("离线 · 3 位成员", isJapanese = false))
        assertEquals("决策收件箱", UiText.tr("决策收件箱", isJapanese = false))
    }

    @Test
    fun roomMemberCountRulesTranslateToKorean() {
        assertEquals("턴 2/5 · 멤버 3명", ko("第 2/5 轮 · 3 位成员"))
        assertEquals("MacBook Pro · 멤버 4명", ko("MacBook Pro · 4 位成员"))
        assertEquals("오프라인 · 멤버 3명", ko("离线 · 3 位成员"))
        assertEquals(
            "멤버 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS}명 선택",
            ko("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员")
        )
        assertEquals("멤버 2–4명을 선택해 주세요", ko("请选择 2–4 位成员"))
        assertEquals("멤버 2–6명을 선택해 주세요", ko("请选择 2–6 位成员"))
        assertEquals("멤버 3명", ko("3 位成员"))
    }

    @Test
    fun decisionInboxAndApprovalStringsTranslateToKorean() {
        assertEquals("결정 보관함", ko("决策收件箱"))
        assertEquals("대기 중인 결정이 없어요", ko("暂无待处理决策"))
        assertEquals("이미 처리됨", ko("已被处理"))
        assertEquals("만료됨", ko("已过期"))
        assertEquals("방금", ko("刚刚"))
        assertEquals("5분 전", ko("5 分钟前"))
        assertEquals("2시간 전", ko("2 小时前"))
        assertEquals("1일 전", ko("1 天前"))
        assertEquals("한 번만 허용", ko("允许一次"))
        assertEquals("이 작업에 허용", ko("本次任务允许"))
        assertEquals("항상 허용", ko("始终允许"))
        assertEquals("항상 거부", ko("始终拒绝"))
        assertEquals("확인", ko("确认"))
        assertEquals("결정을 제출하지 못했어요(HTTP 500)", ko("决策提交失败（HTTP 500）"))
        assertEquals("처리됨 · 한 번만 허용", ko("已处理 · 한 번만 허용"))
        assertEquals("대화방", ko("协作群"))
        assertEquals("승인", ko("审批"))
        assertEquals("스캔하여 페어링", ko("扫码配对"))
    }

    @Test
    fun koreanAndJapaneseCoverTheSameSourceKeys() {
        val samples = listOf(
            "协作群", "审批", "同步", "对话", "关闭", "取消", "允许一次",
            "决策收件箱", "管理员调度", "扫码配对", "个人智能体", "离线只读"
        )
        for (zh in samples) {
            val japanese = ja(zh)
            val korean = ko(zh)
            assertEquals("Japanese should translate $zh", true, japanese != zh)
            assertEquals("Korean should translate $zh", true, korean != zh)
            assertEquals("Korean should not keep Japanese $zh", true, korean != japanese)
        }
    }

    @Test
    fun dsBotSecretCardStringsTranslateToJapaneseAndKorean() {
        assertEquals("すべての Bot", ja("所有 Bot"))
        assertEquals("모든 Bot", ko("所有 Bot"))
        assertEquals("Chief に NAS_PASSWORD の使用を許可しますか？", ja("允许 Chief 使用 NAS_PASSWORD？"))
        assertEquals("Chief이(가) NAS_PASSWORD을(를) 사용하도록 허용할까요?", ko("允许 Chief 使用 NAS_PASSWORD？"))
        assertEquals("Chief がキーを必要としています", ja("Chief 需要一个密钥"))
        assertEquals("Chief에 키가 필요해요", ko("Chief 需要一个密钥"))
        assertEquals("NAS_PASSWORD の値", ja("NAS_PASSWORD 的值"))
        assertEquals("NAS_PASSWORD 값", ko("NAS_PASSWORD 的值"))
        assertEquals("Chief のみ", ja("仅限 Chief"))
        assertEquals("Chief만", ko("仅限 Chief"))
        assertEquals("少なくとも 4 文字必要です。", ja("至少需要 4 个字符。"))
        assertEquals("최소 4자 이상이어야 해요.", ko("至少需要 4 个字符。"))
        assertEquals("1回だけ提供", ja("单次提供"))
        assertEquals("한 번만 제공", ko("单次提供"))
        assertEquals("ファイルに保存", ja("保存到文件"))
        assertEquals("파일에 저장", ko("保存到文件"))
        val fallbackNotice = "请在电脑端 BotArk 或 DS Bot 客户端中安全填写；密钥不会作为聊天消息发送。"
        val readOnlyNotice = "DS Bot 当前为只读模式，请在 DS Bot 原生客户端中处理此卡片。"
        assertTrue(ja(fallbackNotice) != fallbackNotice)
        assertTrue(ko(fallbackNotice) != fallbackNotice)
        assertTrue(ja(fallbackNotice) != ko(fallbackNotice))
        assertTrue(ja(readOnlyNotice) != readOnlyNotice)
        assertTrue(ko(readOnlyNotice) != readOnlyNotice)
        assertTrue(ja(readOnlyNotice) != ko(readOnlyNotice))
    }

    @Test
    fun detectAppLanguageMapsChineseJapaneseKoreanAndDefaultsToEnglish() {
        assertEquals(AppLanguage.JA, detectAppLanguage(java.util.Locale.JAPAN))
        assertEquals(AppLanguage.JA, detectAppLanguage(java.util.Locale.forLanguageTag("ja-JP")))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.KOREA))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.forLanguageTag("ko-KR")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.SIMPLIFIED_CHINESE))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-CN")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-TW")))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.US))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.forLanguageTag("en-GB")))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.FRANCE))
    }

    @Test
    fun englishRendersEnglishCopyInsteadOfChineseFallback() {
        assertEquals("Offline · 3 members", en("离线 · 3 位成员"))
        assertEquals("Decision Inbox", en("决策收件箱"))
        assertEquals("Rooms", en("协作群"))
        assertEquals("Approvals", en("审批"))
        assertEquals("Allow once", en("允许一次"))
        assertEquals("Approve", en("批准"))
        assertEquals("Turn 2/5 · 3 members", en("第 2/5 轮 · 3 位成员"))
        assertEquals("Couldn't submit decision (HTTP 500)", en("决策提交失败（HTTP 500）"))
        assertEquals("5m ago", en("5 分钟前"))
    }

    @Test
    fun englishJapaneseAndKoreanShareIdenticalPlainKeysAndRegexRules() {
        val enKeys = UiText.englishPlain.keys
        val jaKeys = UiText.plain.keys
        val koKeys = UiText.koreanPlain.keys
        assertEquals("JA plain keys drifted from EN", enKeys, jaKeys)
        assertEquals("KO plain keys drifted from EN", enKeys, koKeys)

        val enPatterns = UiText.englishRules.map { it.first.pattern }
        val jaPatterns = UiText.rules.map { it.first.pattern }
        val koPatterns = UiText.koreanRules.map { it.first.pattern }
        assertEquals("JA regex rules drifted from EN", enPatterns, jaPatterns)
        assertEquals("KO regex rules drifted from EN", enPatterns, koPatterns)
    }

    @Test
    fun newParityStringsTranslateToEnglishJapaneseAndKorean() {
        val plainSamples = listOf(
            "批准", "更新", "权限", "查看代码预览", "收起代码预览", "摘要",
            "分支自原协作群", "原协作群已不在列表中", "发送结论到主群", "发送结论到主群失败",
            "已发送到主群", "引用", "群记忆", "提示词预算", "关键决策", "产出物",
            "备注", "预设", "最大字符数", "记忆上限", "最近消息窗口", "单条消息上限",
            "紧凑", "默认", "自定义", "消息与审批", "只读"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Branched from Launch", en("分支自 Launch"))
        assertEquals("Launch から分岐", ja("分支自 Launch"))
        assertEquals("Launch에서 분기됨", ko("分支自 Launch"))
        assertEquals("From Claude Desktop", en("来自 Claude Desktop"))
        assertEquals("Claude Desktop から", ja("来自 Claude Desktop"))
        assertEquals("Claude Desktop에서", ko("来自 Claude Desktop"))
        assertEquals("Qwen needs your decision", en("Qwen 需要你的决策"))
        assertEquals("Qwen が判断を求めています", ja("Qwen 需要你的决策"))
        assertEquals("Qwen에 결정이 필요해요", ko("Qwen 需要你的决策"))
        assertEquals("12 messages folded", en("已折叠 12 条消息"))
        assertEquals("References (3)", en("引用（3）"))
        assertEquals("参照（3）", ja("引用（3）"))
        assertEquals("참조 (3)", ko("引用（3）"))
    }

    @Test
    fun roomEligibilityStringsNameTodayInsteadOfOrcaAcrossLocales() {
        val emptyMembers = "暂无可用成员，请先在电脑端 BotArk 连接至少两个智能体（Today Bot 暂不支持协作群聊）。"
        val todayRejected = "Today Bot 暂不支持加入协作群聊"

        assertEquals(
            "No eligible members. Connect at least two agents in BotArk on your desktop first (Today bots can't join collaboration rooms yet).",
            en(emptyMembers)
        )
        assertEquals(
            "利用可能なメンバーがいません。先に PC 側 BotArk で2つ以上のエージェントを接続してください（Today Bot は協働グループチャットにまだ対応していません）。",
            ja(emptyMembers)
        )
        assertEquals(
            "사용할 수 있는 멤버가 없어요. 먼저 데스크톱 BotArk에서 Bot을 두 개 이상 연결해 주세요(Today Bot은 아직 협업 대화방에 참여할 수 없어요).",
            ko(emptyMembers)
        )

        assertEquals("Today bots aren't supported in collaboration rooms yet", en(todayRejected))
        assertEquals("Today Bot は協働グループチャットにまだ対応していません", ja(todayRejected))
        assertEquals("Today Bot은 아직 협업 대화방에 참여할 수 없어요", ko(todayRejected))

        for (zh in listOf(emptyMembers, todayRejected)) {
            for (localized in listOf(en(zh), ja(zh), ko(zh))) {
                assertTrue("Should name Today: $localized", localized.contains("Today"))
                assertTrue("Should not exclude Orca: $localized", !localized.contains("Orca"))
            }
        }
    }

    @Test
    fun chineseLocaleKeepsSourceCopy() {
        assertEquals("离线 · 3 位成员", UiText.tr("离线 · 3 位成员", AppLanguage.ZH))
        assertEquals("决策收件箱", UiText.tr("决策收件箱", AppLanguage.ZH))
        assertEquals("发送结论到主群", UiText.tr("发送结论到主群", AppLanguage.ZH))
    }

    @Test
    fun p1ParityStringsTranslateToEnglishJapaneseAndKorean() {
        val plainSamples = listOf(
            "该运行已结束", "停止运行失败", "导出对话", "导出对话失败", "导出对话需要连接电脑端",
            "无法打开系统分享面板", "导出 Markdown…", "导出 JSON…", "复制为 Markdown",
            "已复制 Markdown", "已复制 Markdown（内容已截断）", "内容较长，已截断导出",
            "实时运行", "停止此运行？", "已卡住", "目标已移除",
            "回复中", "等待工具", "等待审批", "重试中", "插入"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Live Runs", en("实时运行"))
        assertEquals("実行中のラン", ja("实时运行"))
        assertEquals("실시간 실행", ko("实时运行"))
        assertEquals("Stuck", en("已卡住"))
        assertEquals("停滞中", ja("已卡住"))
        assertEquals("멈춤", ko("已卡住"))
        assertEquals("Export Markdown…", en("导出 Markdown…"))
        assertEquals("Markdown をエクスポート…", ja("导出 Markdown…"))
        assertEquals("Markdown으로 보내기…", ko("导出 Markdown…"))
        assertEquals("Couldn't stop the run (HTTP 500)", en("停止运行失败（HTTP 500）"))
        assertEquals("実行の停止に失敗（HTTP 500）", ja("停止运行失败（HTTP 500）"))
        assertEquals("실행을 중지하지 못했어요(HTTP 500)", ko("停止运行失败（HTTP 500）"))
        assertEquals("Couldn't load prompt templates (HTTP 404)", en("获取提示词模板失败（HTTP 404）"))
        assertEquals("プロンプトテンプレートの取得に失敗（HTTP 404）", ja("获取提示词模板失败（HTTP 404）"))
        assertEquals("프롬프트 템플릿을 불러오지 못했어요(HTTP 404)", ko("获取提示词模板失败（HTTP 404）"))
        assertEquals("Couldn't export transcript (HTTP 500)", en("导出对话失败（HTTP 500）"))
        assertEquals("会話のエクスポートに失敗（HTTP 500）", ja("导出对话失败（HTTP 500）"))
        assertEquals("대화 보내기에 실패했어요(HTTP 500)", ko("导出对话失败（HTTP 500）"))
    }
}
