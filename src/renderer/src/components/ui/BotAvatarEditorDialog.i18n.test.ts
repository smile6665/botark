import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { desktopCopy } from '@/lib/desktopCopy'
import { translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import { usePrefsStore, type Locale } from '@/store/prefsStore'

const DIALOG_SOURCE = readFileSync(resolve(__dirname, 'BotAvatarEditorDialog.tsx'), 'utf8')

const NEW_MUSE_PORTRAIT_KEYS = [
  'Muse denied avatar access. Check Gadget identity permissions.',
  'Could not read the Muse Gadget identity.',
  'Found the Muse avatar but could not download it.',
  'The Muse avatar exceeds 512 KiB and no smaller image was available.',
  'The Muse image was empty or unsupported.',
  'Unrecognized Muse avatar URL.',
  'Synced the Muse name “{0}”, but Muse did not return an importable avatar image.',
  'Muse did not return an importable avatar image.',
  'Idle and working clips',
  'Idle clip',
  'Working clip only',
  'No clip available. Showing photo.',
  'Pause animation',
  'Play animation'
] as const

const RETIRED_KEYS = [
  'Synced the Muse name “{0}”. This account has no custom avatar.',
  'This Muse account has no custom avatar yet.'
] as const

const HAN_RE = /\p{Script=Han}/u
const KANA_RE = /[\u3040-\u30ff]/
const HALFWIDTH_KANA_RE = /[\uFF61-\uFF9F]/
const HANGUL_SYLLABLE_RE = /[\uAC00-\uD7A3]/
const HANGUL_JAMO_RE = /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/
const KO_FORMAL_RE = /습니다|합니다|십시오|하시오/
const JA_SIMPLIFIED_TRAP_RE = /[请该这还为发见开关门问时间读听电脑网络线顾颜风飞馆验龙龟从众优亿仅备传准击则刚创别劝办务动劳势医协卫厅历压厌县双团围图圆坏块坚墙壮处夺奋奖妇妈婴孙宁宝审宪宽宾对寻导寿尔尘尝尽层岁岗岛岭峡币帅师帐带帮广庆库应庙废张弯弹归录彻径忆忧怀态总恶恼惊惧惨惯愤愿戏战户扩扫扬扰护报拟拥拦拧拨择挂挡挣挤挥捞损捡换据掷揽搁搂搅摄摆摇摊撑攒敌敛斋昼显晋晒晓晕暂杀杂权杨极构枢枣枫柜标栈栋栏树样档桥桦桩梦检楼槛樱橱欢欧歼殴毁毕汉汤沟沥沦沧沪泞泪泻泼泽洁洒浅浆浇浊测济浑浓涛涟涡涤润涧涨涩渊渐渔渗湾溃溅滚滞滤滥滨滩澜濑濒灿炉炽烁烂烛烦烧烩烫烬焕爱爷牵牺犹狭狮狱猎献环现琐琼瑶畅畴疗疮疯痉痒瘾癣皱盐监盖盗盘睁瞒瞩码砖砚础硕碍碱礼祷祸离积称秽税稳穷窃窍窑窜窝窥竖竞笔笺笼筛筝筹签简箩箫篓篮篱类粪粮紧纠红纤约级纪纬纯纱纲纳纵纶纷纸纹纺纽练组绅细织终绊绍经绑绒结绕绘给绚绝绞统绢绣继绩绪绫续绮绯绰绳维绵绷绸综绽绿缀缆缉缎缓缔缕编缘缚缝缠缩缴罗罚罢羁耸聂聋职联聪肃肠肤肾肿胀胁胆胫胶脏脐脓脱脸腻腾舆舰舱艰艳芜芦苇苍苏茎茧荆荐荚荞荡荣荧荫药莱莲获莹莺萝萤营萧萨蒋蓝蓟蔼蕴虏虑虚虽虾蚀蚁蚂蛎蛊蛮蛰蜕蜗蜡蝇蝉蝎衅衔补衬袄袅袜袭裆裤褛褴观规觅视觇览觉觊觎觑触誉誊计订讥讨让讪讫训议讯记讲讳讴讶讷许讹论讼讽设访诀证评诅识诈诉诊诋词诏译试诘诙诚诛诞诟诠诡询诣诤详诧诫诬误诰诱诲诳诵诸诹诺诽课诿谁调谄谅谆谈谊谋谌谍谎谏谐谑谒谓谔谕谗谘谙谚谛谜谟谢谣谤谥谦谧谨谩谪谬谭谱谴贝贞负贡财责贤败账货质贩贪贫贬购贮贯贰贱贲贴贵贷贸费贺贻贼贾贿赂赃资赈赊赋赌赎赏赐赔赖赘赚赛赞赠赢赵赶趋跃践跷跻踊踌踪躯轧轨轩转轮软轰轲轴轶轻轼载轿较辅辆辈辉辊辍辐辑输辕辖辗辙辞辩辫边辽达迁过迈运进远违连迟迩迹适选逊递逻遗遥邓邬邮邹邻郁郑郸酝酱酿释鉴针钉钊钒钓钗钙钝钞钟钠钢钥钦钧钨钩钮钯钰钱钳钴钵钻钼钽钾铀铁铂铃铅铆铋铎铐铜铝铠铡铢铣铤铨铬铭铮铰铲铳铵银铸铺链销锁锂锄锅锆锈锉锋锌锐锑锗错锚锡锢锣锤锥锦锭键锯锰锹锻镀镁镇镉镌镍镐镓镖镜镣镰镶长闪闭闯闰闲闷闸闹闺闻闽阀阁阂阅阉阐阑阔阖阙队阳阴阵阶际陆陇陈陕陨险随隐隶难雏雳雾霁霉霭靓靥韦韧韩韫韬韵页顶顷项须顽顿颁颂预颅领颇颈颊颌频颓颔颖颗题颚额颞颠颤颦颧飒飓飘飙飚饥饨饪饯饰饱饲饵饶饷饺饼饿馁馄馅馈馋馍馏馒驭驮驯驰驱驳驴驶驸驹驻驼驾驿骁骂骄骆骇骊骋骏骑骗骚骛骜骡骤髅髋鬓鱿鲁鲍鲑鲔鲜鲤鲫鲸鳄鳅鳌鳍鳗鳞鸠鸡鸢鸥鸦鸪鸭鸯鸳鸵鸽鸾鸿鹃鹅鹉鹊鹏鹑鹕鹦鹧鹫鹬鹭鹰麸黉黾龋龌无东乐]/
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const DICTIONARIES: ReadonlyArray<readonly [Exclude<Locale, 'en' | 'zh'>, Record<string, string>]> = [
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

function slots(text: string): string[] {
  return (text.match(/\{\d+\}/g) ?? []).sort()
}

function extractDesktopCopyPairs(source: string): Array<{ zh: string; en: string }> {
  const pattern = /desktopCopy\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*,\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g
  const pairs: Array<{ zh: string; en: string }> = []
  for (const match of source.matchAll(pattern)) {
    pairs.push({ zh: (match[1] ?? match[2])!, en: (match[3] ?? match[4])! })
  }
  return pairs
}

function extractTranslateKeys(source: string): string[] {
  const pattern = /\bt\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g
  return [...source.matchAll(pattern)].map((match) => (match[1] ?? match[2])!)
}

function expectCleanText(value: string, label: string): void {
  expect(value.trim().length, `${label} empty`).toBeGreaterThan(0)
  expect(value.normalize('NFC'), `${label} not NFC`).toBe(value)
  expect(LONE_SURROGATE_RE.test(value), `${label} lone surrogate`).toBe(false)
  expect(value.includes('\uFFFD'), `${label} replacement char`).toBe(false)
  expect(value.includes('  '), `${label} double space`).toBe(false)
}

const originalLocale = usePrefsStore.getState().locale

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
})

describe('BotAvatarEditorDialog Muse portrait i18n', () => {
  const pairs = extractDesktopCopyPairs(DIALOG_SOURCE)
  const translateKeys = extractTranslateKeys(DIALOG_SOURCE)

  it('extracts every desktopCopy and t() call including all 14 new Muse portrait strings', () => {
    expect(pairs.length).toBeGreaterThanOrEqual(18)
    const englishKeys = new Set(pairs.map((pair) => pair.en))
    for (const key of NEW_MUSE_PORTRAIT_KEYS) {
      expect(englishKeys.has(key), `dialog missing ${key}`).toBe(true)
    }
    for (const retired of RETIRED_KEYS) {
      expect(englishKeys.has(retired), `dialog still uses retired ${retired}`).toBe(false)
    }
    expect(translateKeys).toContain('Bot appearance')
    expect(translateKeys).toContain('Change photo')
  })

  it('translates every desktopCopy string into ja, es, ko, and ca with matching slots and clean Unicode', () => {
    for (const { zh, en } of pairs) {
      expectCleanText(zh, `zh:${en}`)
      expect(zh, `zh lacks Han for ${en}`).toMatch(HAN_RE)
      expect(slots(zh), `zh slots for ${en}`).toEqual(slots(en))
      for (const [locale, dict] of DICTIONARIES) {
        const value = dict[en]
        expect(value, `${locale} missing ${en}`).toEqual(expect.any(String))
        expectCleanText(value!, `${locale}:${en}`)
        expect(value, `${locale} left English fallback for ${en}`).not.toBe(en)
        expect(slots(value!), `${locale} slots for ${en}`).toEqual(slots(en))
        if (en.includes('Muse')) expect(value, `${locale} dropped Muse in ${en}`).toContain('Muse')
      }
    }
  })

  it('keeps Korean in polite 해요체 Hangul and Japanese in kana + shinjitai without Simplified-only characters', () => {
    for (const { en } of pairs) {
      const ko = KO[en]!
      expect(HANGUL_SYLLABLE_RE.test(ko), `ko lacks Hangul: ${ko}`).toBe(true)
      expect(HAN_RE.test(ko), `ko contains Han: ${ko}`).toBe(false)
      expect(KANA_RE.test(ko), `ko contains kana: ${ko}`).toBe(false)
      expect(HANGUL_JAMO_RE.test(ko), `ko contains isolated jamo: ${ko}`).toBe(false)
      expect(KO_FORMAL_RE.test(ko), `ko uses 합쇼체: ${ko}`).toBe(false)

      const ja = JA[en]!
      expect(KANA_RE.test(ja), `ja lacks kana: ${ja}`).toBe(true)
      expect(JA_SIMPLIFIED_TRAP_RE.test(ja), `ja contains Simplified-only char: ${ja}`).toBe(false)
      expect(HANGUL_SYLLABLE_RE.test(ja), `ja contains Hangul: ${ja}`).toBe(false)
      expect(HALFWIDTH_KANA_RE.test(ja), `ja contains half-width kana: ${ja}`).toBe(false)

      expect(HAN_RE.test(ES[en]!), `es contains Han: ${ES[en]}`).toBe(false)
      expect(HAN_RE.test(CA[en]!), `ca contains Han: ${CA[en]}`).toBe(false)
    }
  })

  it('renders desktopCopy in all six locales with {0} interpolated', () => {
    for (const { zh, en } of pairs) {
      const args = en.includes('{0}') ? ['Kai'] : undefined
      const expected: Record<Locale, string> = {
        en: args ? en.replace('{0}', 'Kai') : en,
        zh: args ? zh.replace('{0}', 'Kai') : zh,
        ja: args ? JA[en]!.replace('{0}', 'Kai') : JA[en]!,
        es: args ? ES[en]!.replace('{0}', 'Kai') : ES[en]!,
        ko: args ? KO[en]!.replace('{0}', 'Kai') : KO[en]!,
        ca: args ? CA[en]!.replace('{0}', 'Kai') : CA[en]!
      }
      for (const [locale, text] of Object.entries(expected) as Array<[Locale, string]>) {
        usePrefsStore.setState({ locale })
        const rendered = desktopCopy(zh, en, args)
        expect(rendered, `${locale}:${en}`).toBe(text)
        expect(rendered, `${locale}:${en} unresolved slot`).not.toMatch(/\{\d+\}/)
      }
    }
  })

  it('keeps every t() label translated in all five non-English dictionaries', () => {
    for (const key of translateKeys) {
      for (const [locale, dict] of [['zh', ZH], ...DICTIONARIES] as const) {
        const value = dict[key]
        expect(value, `${locale} missing t(${key})`).toEqual(expect.any(String))
        expectCleanText(value!, `${locale}:t(${key})`)
        expect(translate(locale, key, { reason: 'bad file' }), `${locale}:${key}`).not.toMatch(/\{reason\}/)
      }
    }
  })
})
