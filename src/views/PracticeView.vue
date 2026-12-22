<script setup>
import { ref, reactive, computed, nextTick, onMounted, onActivated, onBeforeUnmount, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useWords, loadState, weightedPickIndex } from '../composables/useWords'
import { useHistory } from '../composables/useHistory'
import { useWrongBook } from '../composables/useWrongBook'
import { isAnswerMatch, stemOf, displayTokensOf, diffUserLine, diffAnswerWords } from '../utils/wordDiff'
import { api } from '../api/index.js'
import AiUsageCard from '../components/AiUsageCard.vue'
import AnswerHistorySheet from '../components/AnswerHistorySheet.vue'

const router = useRouter()
const route = useRoute()
const pendingWord = ref(null) // 从词句库/今日记录跳转来的指定背诵词
// 最近一次"跳转背诵"指定的词句 id：条件背会按组条件把不在池内的题换掉，跳转来的题必须豁免这一次
const jumpedWordId = ref(null)
const { words, settings, incrementCount, isMastered } = useWords()
const { getTodayStats, getTodayRecords, getTodayUniqueStats, addRecord } = useHistory()
const { addWrong, removeWrong, getValidWrongWords } = useWrongBook()

// 出题来源：'all' = 全部未背熟词库；'wrong' = 仅错题本
const sourceMode = ref('all')
// 背诵模式：'random' = 随机背诵（整词库）；'group' = 简易分组背诵（按静态分配组出题）；'condgroup' = 条件分组背诵（按保存的筛选条件实时出题）
const savedMode = localStorage.getItem('vt_practice_mode')
const practiceMode = ref(savedMode === 'group' || savedMode === 'condgroup' ? savedMode : 'random')
const groups = ref([]) // { id, name, seq, size, mastered }
const groupTotal = ref(0) // 当前词库总词数
const selectedGroupId = ref(null) // 当前选中分组：从后端 settings 读取，不用前端记忆
let selectionLoaded = false
let selectionKnown = false // 后端记忆是否已成功取到（取不到时不能用"第一组"覆盖）
// 条件背选中组的本地缓存：iOS 后台冻结后重载、首包网络抖动时后端记忆可能读不到，
// 先用本地缓存兜底，避免选中组被"默认第一组"顶替
const COND_CACHE_KEY = 'vt_cond_group_ids'
function readCondCache() {
  try {
    const a = JSON.parse(localStorage.getItem(COND_CACHE_KEY) || '[]')
    return Array.isArray(a) ? a.map((x) => Number(x)).filter((n) => n > 0) : []
  } catch (e) {
    return []
  }
}
function cacheCondSelection(ids) {
  try { localStorage.setItem(COND_CACHE_KEY, JSON.stringify(ids || [])) } catch (e) {}
}
function saveCondSelection() {
  // 用户主动换组：跳转指定词的豁免失效（否则新组池里的题一直被压着）
  jumpedWordId.value = null
  cacheCondSelection(selectedCondGroupIds.value)
  api.saveSelection({ condGroupIds: selectedCondGroupIds.value }).catch(() => {})
}
const showGroupModal = ref(false) // 分组设置弹框
const draftGroups = ref([]) // 弹框编辑副本
const groupError = ref('')
const reshuffling = ref(false)
// 重新分配后的短暂提示：列表数量不变，但组内词句已换过
const reshuffleFlash = ref(false)
let reshuffleTimer = null
function flashReshuffled() {
  reshuffleFlash.value = true
  if (reshuffleTimer) clearTimeout(reshuffleTimer)
  reshuffleTimer = setTimeout(() => { reshuffleFlash.value = false }, 4000)
}
// 条件分组：每个组 = 一组保存的筛选条件（出题来源 + 类型 + 关键字），作为题源
const condGroups = ref([]) // { id, name, seq, sourceMode, typeFilter, keywords }
// 条件分组可多选：出题池 = 各选中组命中的词句并集
const selectedCondGroupIds = ref(readCondCache())
const draftCondIds = ref([]) // 选择弹层的草稿（点完成后才生效）
const selectedCondGroupId = computed(() => (selectedCondGroupIds.value.length === 1 ? selectedCondGroupIds.value[0] : null))
const isMultiCond = computed(() => selectedCondGroupIds.value.length > 1)
const showCondGroupModal = ref(false) // 条件分组设置弹框
const condGroupError = ref('')
// 条件分组设置弹框的编辑器状态：null=列表视图；对象=编辑中（id 为 null 表示新增）
const condEditing = ref(null)
watch(practiceMode, (m) => localStorage.setItem('vt_practice_mode', m))
// 条件分组模式下筛选面板只读（选中组后条件填充到筛选，但不能编辑）
const isCondReadonly = computed(() => practiceMode.value === 'condgroup')

// 读取后端记忆的当前分组（条件背 / 分组背）
async function loadSelection() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await api.getSelection()
      if (r && r.groupId) selectedGroupId.value = Number(r.groupId)
      if (r && Array.isArray(r.condGroupIds) && r.condGroupIds.length) {
        selectedCondGroupIds.value = r.condGroupIds.map((x) => Number(x)).filter((n) => n > 0)
      } else if (r && r.condGroupId) {
        selectedCondGroupIds.value = [Number(r.condGroupId)]
      }
      // 取到响应即视为已确认（后端确实没有记忆时为空数组，交给 loadCondGroups 兜底第一组）
      selectionKnown = true
      cacheCondSelection(selectedCondGroupIds.value)
      return true
    } catch (e) {
      // iOS 后台冻结恢复时首包常失败：退避重试，失败期间绝不用第一组覆盖后端记忆
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)))
    }
  }
  return false
}

async function loadGroups() {
  try {
    const r = await api.getGroups()
    groups.value = r.groups
    groupTotal.value = r.total
    if (practiceMode.value === 'group' && groups.value.length) {
      if (!selectedGroupId.value || !groups.value.some((g) => g.id === selectedGroupId.value)) {
        selectedGroupId.value = groups.value[0].id
        api.saveSelection({ groupId: selectedGroupId.value }).catch(() => {})
      }
      if (groups.value.length && !current.value) next()
    }
  } catch (e) {}
}
// 把某条件组的筛选条件应用到当前筛选（condgroup 模式下筛选被锁定为该组条件）
function applyCondGroupFilters(g) {
  sourceMode.value = g.sourceMode || 'all'
  typeFilter.value = g.typeFilter || 'all'
  masteryLimit.value = g.masteryLimit === null || g.masteryLimit === undefined ? null : Number(g.masteryLimit)
  keywordFilters.value = Array.isArray(g.keywords) ? [...g.keywords] : []
  remarkFilter.value = g.remarkFilter === 'none' ? 'none' : 'any'
}
async function loadCondGroups() {
  try {
    const r = await api.getCondGroups()
    condGroups.value = r.groups || []
    if (practiceMode.value === 'condgroup') {
      const validIds = selectedCondGroupIds.value.filter((id) => condGroups.value.some((g) => Number(g.id) === Number(id)))
      if (validIds.length) {
        selectedCondGroupIds.value = validIds
      } else if (selectionKnown && condGroups.value.length) {
        // 记忆已确认且确实没有可用选择：只在界面兜底第一组，不回写后端
        selectedCondGroupIds.value = [condGroups.value[0].id]
      } else {
        // 记忆未取到或分组列表异常为空：保持现状等待重试，绝不把"第一组"写回后端
        return
      }
      // 载入路径只同步本地缓存、不写后端：后端记忆只由用户显式选择/删除改写
      cacheCondSelection(selectedCondGroupIds.value)
      if (selectedCondGroupIds.value.length === 1) {
        const g = condGroups.value.find((x) => Number(x.id) === Number(selectedCondGroupIds.value[0]))
        if (g) applyCondGroupFilters(g)
      } else {
        // 多选时筛选由各组条件决定，清空 UI 筛选避免叠加
        sourceMode.value = 'all'
        typeFilter.value = 'all'
        masteryLimit.value = null
        keywordFilters.value = []
      }
      // 当前题不在本组出题池时强制重出：覆盖刷新/补数时序竞态——words 先到位、组条件后应用，
      // 期间自动出题 watch 可能先按未过滤的全库抽了题（如 festival），组条件应用后旧题不在池内必须换掉
      const isJumped = jumpedWordId.value && current.value && String(current.value.id) === String(jumpedWordId.value)
      if (
        condGroups.value.length &&
        !isJumped &&
        (!current.value || !available.value.some((w) => String(w.id) === String(current.value.id)))
      ) {
        answeredLock.value = false
        next()
      }
    }
  } catch (e) {}
}
// 全局补数完成（iOS 后台冻结恢复 recoverIfEmpty 补数）后：条件背模式重新拉取条件组并应用。
// 补数链路只补 words/records/wrongbook，不含条件组；words 到位但组数据缺失时会卡在"尚未设置条件分组"空状态
function onDataRefreshed() {
  if (practiceMode.value === 'condgroup') loadCondGroups()
}
// 背熟次数文案：0 = 一次都没背对过，语义是「等于 0」；N>0 才是「不超过 N」
function masteryText(n) {
  return Number(n) === 0 ? '= 0' : `≤ ${Number(n)}`
}
// 条件摘要：如 "仅错题本 · 单词 · 关键字：B1L111、B1L112"
function condSummary(g) {
  const s = g.sourceMode === 'wrong' ? '仅错题本' : '全部'
  // 类型为「全部」时不重复展示（避免出现「全部 · 全部」）
  const t = g.typeFilter === 'all' ? '' : (typeFilterOptions.find((o) => o.value === g.typeFilter) || {}).label || ''
  const k = Array.isArray(g.keywords) && g.keywords.length ? `关键字：${g.keywords.join('、')}` : ''
  const m =
    g.masteryLimit === null || g.masteryLimit === undefined ? '' : `背熟 ${masteryText(g.masteryLimit)} 次`
  const r = g.remarkFilter === 'none' ? '备注为空' : ''
  return [s, t, m, k, r].filter(Boolean).join(' · ')
}
// 条件组实际可背词句数：组条件 ∩ 未背熟（与出题池同口径）
function condGroupPoolCount(g) {
  const kw = (g.keywords || []).map((x) => String(x || '').trim()).filter(Boolean)
  const matchK = (w) =>
    !kw.length ||
    kw.some((k) =>
      [w.english, w.chinese, w.remark || ''].some((f) => String(f || '').toLowerCase().includes(k.toLowerCase()))
    )
  const matchT = (w) => g.typeFilter === 'all' || (w.type || 'word') === g.typeFilter
  const mLimit = g.masteryLimit === null || g.masteryLimit === undefined ? null : Number(g.masteryLimit)
  const matchM = (w) => mLimit === null || (Number(w?.count) || 0) <= mLimit
  const matchR = (w) => (g.remarkFilter || 'any') !== 'none' || !String(w?.remark || '').trim()
  let list = words.value.filter((w) => !isMastered(w) && matchT(w) && matchM(w) && matchK(w) && matchR(w))
  if (g.sourceMode === 'wrong') {
    const ids = new Set(wrongValid.value.map((w) => String(w.id)))
    list = list.filter((w) => ids.has(String(w.id)))
  }
  return list.length
}
// 词库变化（录入/删除/背诵次数）时刷新分组统计
watch(() => words.value, loadGroups, { deep: true })
// 词库变化且当前无题时自动出题（如空词库时先录入了词句再回到背诵页）
// 同时监听数组引用与长度：iOS 后台冻结恢复时 loadAll 会整体替换 words 数组（长度可能不变），
// 只监听 length 会漏掉该场景，导致条件背等 current 为空时补数据后不出题
watch(
  () => [words.value, words.value.length],
  () => {
    // 条件背模式：words 已变化但条件组数据缺失（如 iOS 后台恢复时组加载失败/未加载）时补拉一次，
    // 否则 available 出题池为空，条件背会卡在"尚未设置条件分组"空状态不出题
    if (practiceMode.value === 'condgroup' && !condGroups.value.length) {
      loadCondGroups()
    }
    if (!current.value || !words.value.some((w) => String(w.id) === String(current.value.id))) {
      if (available.value.length) next()
    }
  }
)
// 类型筛选：'all' | 'word' | 'phrase' | 'sentence'
const typeFilter = ref('all')
const typeFilterOptions = [
  { value: 'all', label: '全部' },
  { value: 'word', label: '单词' },
  { value: 'phrase', label: '短语' },
  { value: 'sentence', label: '句子' },
]
// 背熟次数筛选：null=全部；输入正整数 N = 只出「背诵次数 < N」的词（count 为已背对次数）
const masteryLimit = ref(null)
const draftMasteryLimit = ref('')
// 规范化背熟次数：空 / 非数字 / 小于 1 一律视为不限（null）
function normalizeMasteryLimit(v) {
  const s = String(v ?? '').trim()
  if (s === '') return null
  const n = Number(s)
  if (!Number.isFinite(n) || n < 1) return null
  return Math.floor(n)
}
// 背熟次数校验：空=不限；必须是 0..背熟阈值 的整数（0 = 只出从未背对的词）
function validateMastery(v) {
  const s = String(v ?? '').trim()
  if (s === '') return { ok: true, value: null, error: '' }
  const n = Number(s)
  const max = Number(settings.value?.masteryThreshold) || 10
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0)
    return { ok: false, value: null, error: '请输入 0 或更大的整数' }
  if (n > max) return { ok: false, value: null, error: `不能超过背熟阈值（${max}）` }
  return { ok: true, value: n, error: '' }
}
// 是否满足背熟次数条件
const matchMastery = (w, limit = masteryLimit.value) =>
  limit === null || (Number(w?.count) || 0) <= limit
// 备注勾选框：输入框聚焦时第一次点按会被软键盘收起吃掉，改由 touchend 直接处理
let noteTouchStart = null
function onNoteTouchStart(e) {
  const t = e.touches && e.touches[0]
  noteTouchStart = t ? { x: t.clientX, y: t.clientY } : null
}
function onNoteTouchEnd(e, toggle) {
  const t = e && e.changedTouches && e.changedTouches[0]
  const moved = noteTouchStart && t ? Math.hypot(t.clientX - noteTouchStart.x, t.clientY - noteTouchStart.y) : 99
  noteTouchStart = null
  if (moved < 12) toggle()
}
// 备注筛选：none = 只看备注为空的词句（空/纯空格都算空）；any = 不限
const matchRemark = (w, rf = remarkFilter.value) =>
  rf !== 'none' || !String(w?.remark || '').trim()

// ---- 筛选底部面板（出题来源 + 类型 + 关键字） ----
const showFilterSheet = ref(false)
const draftSourceMode = ref('all')
const draftTypeFilter = ref('all')
const remarkFilter = ref('any') // 生效备注筛选：'none' = 仅看备注为空；'any' = 不限
const draftRemarkFilter = ref('any') // 草稿备注筛选
const keywordFilters = ref([]) // 生效关键字（多个 = 组合搜索，命中任一即匹配）：在中文/英文/备注中过滤
const draftKeywords = ref(['']) // 草稿关键字输入框，默认 1 个，最多 50 个
const kwFocusIdx = ref(-1) // 关键字输入框聚焦索引（用于显示清空按钮）
const masteryFocus = ref(false) // 背熟次数输入框聚焦态（用于显示清空按钮）
const filterError = ref('') // 筛选面板背熟次数校验提示
const nameFocus = ref(false) // 条件分组名称输入框聚焦态
const sourceOptions = [
  { value: 'all', label: '全部' },
  { value: 'wrong', label: '仅错题本' },
]
function addKeywordRow() {
  if (draftKeywords.value.length >= 50) return
  draftKeywords.value.push('')
}
function removeKeywordRow(i) {
  if (draftKeywords.value.length <= 1) return
  draftKeywords.value.splice(i, 1)
  if (kwFocusIdx.value >= draftKeywords.value.length) kwFocusIdx.value = -1
}
// 筛选按钮摘要：如 "全部未背熟" / "仅错题本 · 短语"
const filterSummary = computed(() => {
  const s = sourceOptions.find((o) => o.value === sourceMode.value)?.label || '全部未背熟'
  const t =
    typeFilter.value !== 'all'
      ? (typeFilterOptions.find((o) => o.value === typeFilter.value)?.label || '')
      : ''
  const k = keywordFilters.value.length
    ? keywordFilters.value.map((x) => `"${x}"`).join('、')
    : ''
  const m = masteryLimit.value !== null ? `背熟 ${masteryText(masteryLimit.value)} 次` : ''
  const r = remarkFilter.value === 'none' ? '备注为空' : ''
  return [s, t, m, k, r].filter(Boolean).join(' · ')
})
// 是否启用了非默认筛选（用于按钮绿色高亮）
const hasFilter = computed(
  () =>
    sourceMode.value !== 'all' ||
    typeFilter.value !== 'all' ||
    masteryLimit.value !== null ||
    keywordFilters.value.length > 0 ||
    remarkFilter.value === 'none'
)
// 当前生效的筛选条件标签（chips）：仅错题本 / 类型 / 关键字
const activeFilterChips = computed(() => {
  const chips = []
  if (sourceMode.value === 'wrong') chips.push({ key: 'source', label: '仅错题本' })
  if (typeFilter.value !== 'all') {
    const t = typeFilterOptions.find((o) => o.value === typeFilter.value)?.label
    if (t) chips.push({ key: 'type', label: t })
  }
  if (masteryLimit.value !== null) chips.push({ key: 'mastery', label: `背熟次数 ${masteryText(masteryLimit.value)}` })
  if (keywordFilters.value.length) chips.push({ key: 'keyword', label: `关键字：${keywordFilters.value.join('、')}` })
  if (remarkFilter.value === 'none') chips.push({ key: 'remark', label: '备注：为空' })
  return chips
})
// 删除单个筛选条件（微信风格：点标签上的 × 移除）
function removeFilterChip(key) {
  if (key === 'source') sourceMode.value = 'all'
  else if (key === 'type') typeFilter.value = 'all'
  else if (key === 'mastery') masteryLimit.value = null
  else if (key === 'keyword') keywordFilters.value = []
  else if (key === 'remark') remarkFilter.value = 'any'
  lastIndex.value = -1
  clearAutoTimer()
  next()
}
let lastOpenSheetAt = 0
function openFilterSheet() {
  // 触摸按下与点击会各触发一次，400ms 内去重
  const now = Date.now()
  if (now - lastOpenSheetAt < 400) return
  lastOpenSheetAt = now
  if (practiceMode.value === 'condgroup' && isMultiCond.value) {
    showToast(`已选 ${selectedCondGroupIds.value.length} 个条件分组，出题范围由分组条件决定`)
    return
  }
  if (showFilterSheet.value) return
  filterError.value = ''
  draftSourceMode.value = sourceMode.value
  draftTypeFilter.value = typeFilter.value
  draftMasteryLimit.value = masteryLimit.value === null ? '' : String(masteryLimit.value)
  draftKeywords.value = keywordFilters.value.length ? [...keywordFilters.value] : ['']
  draftRemarkFilter.value = remarkFilter.value
  showFilterSheet.value = true
}
// 微信风格确认框（替代 window.confirm）
const confirmDialog = ref(null)
let confirmResolver = null
function openConfirm(text) {
  if (confirmDialog.value) return Promise.resolve(false)
  // 先收起输入框焦点与软键盘：避免光标穿透弹框，也避免第一次点击被"收键盘"吃掉
  const active = document.activeElement
  if (active && typeof active.blur === 'function') { try { active.blur() } catch (e) {} }
  confirmDialog.value = { text }
  return new Promise((resolve) => { confirmResolver = resolve })
}
function answerConfirm(ok) {
  const r = confirmResolver
  confirmResolver = null
  confirmDialog.value = null
  if (r) r(ok)
}

// 保存当前筛选条件为新条件组（仅随机背 / 分组背）
const saveGroupDialog = ref(null) // { name, error }
const toastText = ref('')
let toastTimer = null
let lastSaveGroupAt = 0
let lastOpenSaveAt = 0
function showToast(text) {
  toastText.value = text
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toastText.value = '' }, 1800)
}

// ===== 长按拖动排序（条件分组列表 / 分组背列表 共用） =====
const DRAG_LONG_PRESS = 350 // 长按多久进入拖动
const DRAG_MOVE_TOLERANCE = 8 // 长按期间移动超过该距离视为滚动，取消拖动
const drag = reactive({ kind: null, from: -1, to: -1, startX: 0, startY: 0, dy: 0, active: false, heights: [], timer: null })

function beginDragActive() {
  drag.active = true
  drag.heights = measureDragItems(drag.kind)
  try { if (navigator.vibrate) navigator.vibrate(10) } catch (err) {}
}

function onDragStart(e, i, kind) {
  if (!e.touches || e.touches.length !== 1) return
  // 操作按钮（编辑/删除）上的长按不进入拖动
  if (e.target && e.target.closest && e.target.closest('.cond-card-ops, .g-del')) return
  const t = e.touches[0]
  drag.kind = kind
  drag.from = i
  drag.to = i
  drag.startX = t.clientX
  drag.startY = t.clientY
  drag.dy = 0
  drag.active = false
  if (drag.timer) clearTimeout(drag.timer)
  drag.timer = null
  // 1) 拖动把手上按下即可拖（手机上也不用等长按）2) PC 浏览器“设备模拟”模式：鼠标被当成触摸，
  //    这时不用长按，立即进入拖动，否则快速拖会先被判定成滚动而取消
  const sc = e.sourceCapabilities
  const mouseLike = !!(sc && sc.firesTouchEvents === false)
  const onHandle = !!(e.target && e.target.closest && e.target.closest('.drag-handle'))
  if (mouseLike || onHandle) { beginDragActive(); return }
  drag.timer = setTimeout(() => {
    drag.timer = null
    beginDragActive()
  }, DRAG_LONG_PRESS)
}
// 每项高度（含间距），用于让位位移与目标位置换算
function measureDragItems(kind) {
  const sel = kind === 'cond' ? '.cond-card' : '.group-card'
  const gap = kind === 'cond' ? 8 : 14
  return Array.from(document.querySelectorAll(sel)).map((el) => el.getBoundingClientRect().height + gap)
}
function cancelDragPress() {
  if (drag.timer) { clearTimeout(drag.timer); drag.timer = null }
  drag.kind = null
  drag.from = -1
  drag.to = -1
  drag.dy = 0
  drag.active = false
  drag.heights = []
}
// 根据当前纵向位置算目标下标（触摸/鼠标共用）
function applyDragPos(clientY, e) {
  const dy = clientY - drag.startY
  if (!drag.active) return
  if (e && e.cancelable) e.preventDefault() // 拖动中阻止列表滚动
  // 限制在本列表范围内，避免拖出边界
  let minDy = 0
  let maxDy = 0
  drag.heights.forEach((h, i) => { if (i < drag.from) minDy -= h; if (i > drag.from) maxDy += h })
  drag.dy = Math.max(minDy, Math.min(maxDy, dy))
  let to = drag.from
  let acc = 0
  if (drag.dy > 0) {
    for (let k = drag.from + 1; k < drag.heights.length; k++) {
      if (drag.dy - acc > drag.heights[k] / 2) { acc += drag.heights[k]; to = k } else break
    }
  } else {
    for (let k = drag.from - 1; k >= 0; k--) {
      if (-drag.dy - acc > drag.heights[k] / 2) { acc += drag.heights[k]; to = k } else break
    }
  }
  drag.to = to
}
function onDragMove(e) {
  if (!drag.kind) return
  if (!drag.active) {
    const t = e.touches[0]
    if (Math.abs(t.clientY - drag.startY) > DRAG_MOVE_TOLERANCE || Math.abs(t.clientX - drag.startX) > DRAG_MOVE_TOLERANCE) cancelDragPress()
    return
  }
  applyDragPos(e.touches[0].clientY, e)
}

// PC 鼠标拖拽：按下即可拖（不需要长按），输入框与按钮上按下不触发
function onMouseDragStart(e, i, kind) {
  if (e.button !== 0) return
  if (e.target && e.target.closest && e.target.closest('input, textarea, select, button, .cond-card-ops, .g-del')) return
  // 设备模拟下 touchstart 可能已先占位：接管成鼠标拖动，不等长按
  if (drag.kind) {
    if (drag.kind === kind && drag.from === i && !drag.active) {
      if (drag.timer) { clearTimeout(drag.timer); drag.timer = null }
      beginDragActive()
      document.body.style.userSelect = 'none'
      window.addEventListener('mousemove', onMouseDragMove)
      window.addEventListener('mouseup', onMouseDragEnd)
      e.preventDefault()
    }
    return
  }
  drag.kind = kind
  drag.from = i
  drag.to = i
  drag.startX = e.clientX
  drag.startY = e.clientY
  drag.dy = 0
  beginDragActive()
  document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', onMouseDragMove)
  window.addEventListener('mouseup', onMouseDragEnd)
  e.preventDefault()
}
function onMouseDragMove(e) {
  if (!drag.kind) return
  applyDragPos(e.clientY, e)
}
function onMouseDragEnd() {
  window.removeEventListener('mousemove', onMouseDragMove)
  window.removeEventListener('mouseup', onMouseDragEnd)
  document.body.style.userSelect = ''
  onDragEnd()
}

function onDragEnd() {
  if (!drag.kind) return
  const kind = drag.kind
  const from = drag.from
  const to = drag.to
  const active = drag.active
  cancelDragPress()
  if (!active || from < 0 || to < 0 || from === to) return
  if (kind === 'cond') moveCondGroup(from, to)
  else moveDraftGroup(from, to)
}
// 其它卡片让位位移
function dragShiftOf(i) {
  if (!drag.kind || !drag.active) return 0
  const { from, to, heights } = drag
  if (i === from) return 0
  if (i > from && i <= to) { let s = 0; for (let k = from; k < i; k++) s += heights[k]; return -s }
  if (i < from && i >= to) { let s = 0; for (let k = i + 1; k <= from; k++) s += heights[k]; return s }
  return 0
}
function dragItemStyle(kind, i) {
  if (drag.kind !== kind || !drag.active) return null
  if (i === drag.from) {
    return { transform: `translateY(${drag.dy}px) scale(1.02)`, zIndex: 20, transition: 'none', boxShadow: '0 8px 22px rgba(0, 0, 0, 0.14)' }
  }
  const shift = dragShiftOf(i)
  return shift ? { transform: `translateY(${shift}px)`, transition: 'transform .18s ease' } : null
}
function isDragSource(kind, i) {
  return drag.kind === kind && drag.active && drag.from === i
}
async function moveCondGroup(from, to) {
  const arr = [...condGroups.value]
  const [item] = arr.splice(from, 1)
  arr.splice(to, 0, item)
  arr.forEach((g, i) => (g.seq = i + 1))
  condGroups.value = arr
  try {
    await api.reorderCondGroups(arr.map((g) => g.id))
  } catch (e) {
    showToast('排序保存失败')
    loadCondGroups()
  }
}
function moveDraftGroup(from, to) {
  const arr = [...draftGroups.value]
  const [item] = arr.splice(from, 1)
  arr.splice(to, 0, item)
  arr.forEach((g, i) => (g.seq = i + 1))
  draftGroups.value = arr
  persistGroupOrder()
}
// 拖动后立即保存顺序：关闭面板再打开仍按新顺序（只改 seq，不动组内词与名称/数量）
async function persistGroupOrder() {
  const ids = draftGroups.value.map((g) => g.id).filter(Boolean)
  if (!ids.length) return
  try {
    await api.reorderGroups(ids)
    const seqOf = new Map(ids.map((id, i) => [id, i + 1]))
    groups.value = groups.value
      .map((g) => (seqOf.has(g.id) ? { ...g, seq: seqOf.get(g.id) } : g))
      .sort((x, y) => (Number(x.seq) || 0) - (Number(y.seq) || 0))
  } catch (e) {
    showToast('排序保存失败')
  }
}
function openSaveGroupDialog() {
  const ts = Date.now()
  if (ts - lastOpenSaveAt < 400) return
  lastOpenSaveAt = ts
  if (practiceMode.value === 'condgroup') return
  if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
  let n = condGroups.value.length + 1
  while (condGroups.value.some((g) => g.name === `条件组 ${n}`)) n += 1
  saveGroupDialog.value = { name: `条件组 ${n}`, error: '' }
  setTimeout(() => {
    const el = document.querySelector('.wx-prompt-input')
    if (el && typeof el.focus === 'function') el.focus()
  }, 60)
}
function closeSaveGroupDialog() {
  saveGroupDialog.value = null
}
async function submitSaveGroup() {
  const now = Date.now()
  if (now - lastSaveGroupAt < 400) return
  lastSaveGroupAt = now
  const d = saveGroupDialog.value
  if (!d) return
  const name = String(d.name || '').trim()
  if (!name) { d.error = '请填写分组名称'; return }
  if (name.length > 20) { d.error = '名称不能超过 20 个字'; return }
  const mv = validateMastery(draftMasteryLimit.value)
  if (!mv.ok) { d.error = mv.error; return }
  const maxSeq = condGroups.value.reduce((a, g) => Math.max(a, Number(g.seq) || 0), 0)
  const payload = {
    name,
    seq: maxSeq + 1,
    sourceMode: draftSourceMode.value,
    typeFilter: draftTypeFilter.value,
    masteryLimit: mv.value,
    keywords: draftKeywords.value.map((k) => (k || '').trim()).filter(Boolean),
    remarkFilter: draftRemarkFilter.value,
  }
  try {
    const created = await api.createCondGroup(payload)
    await pinNewCondGroupTop(created && created.id)
    await loadCondGroups()
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
    saveGroupDialog.value = null
    showToast(`已保存为「${name}」`)
  } catch (err) {
    d.error = err?.message || '保存失败，请重试'
  }
}

// 右上角关闭按钮：主动点击直接关闭（不走同一次触摸的 350ms 守卫）
function dismissFilterSheet() {
  if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
  showFilterSheet.value = false
}
function closeFilterSheet() {
  // 刚打开的一瞬间，同一次触摸产生的 click 会落到新出现的遮罩上，忽略它
  if (Date.now() - lastOpenSheetAt < 350) return
  showFilterSheet.value = false
}
async function resetFilterSheet() {
  // 条件背：重置会写回并清空当前分组，先确认
  if (practiceMode.value === 'condgroup' && selectedCondGroup.value) {
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
    const gname = selectedCondGroup.value.name || '当前条件分组'
    const ok = await openConfirm(`重置后「${gname}」的出题来源、类型、背熟次数和关键字都会清空，并保存到这个分组。确定重置吗？`)
    if (!ok) return
  }
  filterError.value = ''
  draftSourceMode.value = 'all'
  draftTypeFilter.value = 'all'
  draftMasteryLimit.value = ''
  draftKeywords.value = ['']
  draftRemarkFilter.value = 'any'
  sourceMode.value = 'all'
  typeFilter.value = 'all'
  masteryLimit.value = null
  keywordFilters.value = []
  remarkFilter.value = 'any'
  showFilterSheet.value = false
  lastIndex.value = -1
  clearAutoTimer()
  // 条件背下重置 = 清空当前组的条件并写回
  if (practiceMode.value === 'condgroup' && selectedCondGroup.value) await persistCondGroupFromFilters()
  next()
}
// 条件背：把当前筛选写回所选条件分组（保证「组条件 = 当前筛选」一致）
async function persistCondGroupFromFilters() {
  if (practiceMode.value !== 'condgroup' || !selectedCondGroup.value) return false
  const g = selectedCondGroup.value
  try {
    await api.updateCondGroup(g.id, {
      name: g.name,
      seq: g.seq,
      sourceMode: sourceMode.value,
      typeFilter: typeFilter.value,
      masteryLimit: masteryLimit.value,
      keywords: keywordFilters.value,
      remarkFilter: remarkFilter.value,
    })
    await loadCondGroups()
    return true
  } catch (err) {
    condGroupError.value = err?.message || '保存到条件分组失败'
    return false
  }
}
let lastApplyAt = 0
async function applyFilterSheet() {
  const now = Date.now()
  if (now - lastApplyAt < 400) return
  lastApplyAt = now
  if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
  const mv = validateMastery(draftMasteryLimit.value)
  if (!mv.ok) {
    filterError.value = mv.error
    return
  }
  filterError.value = ''
  const draftKw = draftKeywords.value.map((t) => String(t || '').trim()).filter(Boolean)
  // 条件背：这里的改动会写回当前条件组，先说明并让用户确认
  const dirty =
    draftSourceMode.value !== sourceMode.value ||
    draftTypeFilter.value !== typeFilter.value ||
    mv.value !== masteryLimit.value ||
    draftKw.join('|') !== keywordFilters.value.join('|') ||
    (draftRemarkFilter.value === 'none' ? 'none' : 'any') !== remarkFilter.value
  if (practiceMode.value === 'condgroup' && selectedCondGroup.value && dirty) {
    const gname = selectedCondGroup.value.name || '当前条件分组'
    const ok = await openConfirm(`保存后会修改条件组「${gname}」的出题条件，确定保存吗？`)
    if (!ok) {
      lastApplyAt = 0 // 取消不算一次提交，允许立刻再次点确定
      return
    }
  }
  sourceMode.value = draftSourceMode.value
  typeFilter.value = draftTypeFilter.value
  masteryLimit.value = mv.value
  keywordFilters.value = draftKeywords.value.map((t) => String(t || '').trim()).filter(Boolean)
  remarkFilter.value = draftRemarkFilter.value
  showFilterSheet.value = false
  lastIndex.value = -1
  clearAutoTimer()
  // 条件背：面板改动直接写回当前条件分组，保持「组条件 = 当前筛选」一致
  if (practiceMode.value === 'condgroup' && selectedCondGroup.value) {
    const saved = await persistCondGroupFromFilters()
    if (!saved) {
      // 写回失败：重新弹出面板并把错误顶到面板里，避免用户以为点一次没生效
      filterError.value = condGroupError.value || '保存到条件分组失败'
      showFilterSheet.value = true
      return
    }
    lastIndex.value = -1
    clearAutoTimer()
    if (current.value && !available.value.some((w) => String(w.id) === String(current.value.id))) {
      answeredLock.value = false
    }
  }
  next()
}
// 关键字匹配：组合搜索（OR）——任一关键字命中中文/英文/备注任一字段即匹配
function matchKeyword(w) {
  if (!keywordFilters.value.length) return true
  const fields = [w.english, w.chinese, w.remark || '']
  return keywordFilters.value.some((k) =>
    fields.some((f) => String(f || '').toLowerCase().includes(k.toLowerCase()))
  )
}
// 当前筛选条件下词句总数（含已背熟）：chips 行右侧"共 N 条"展示
const filteredTotal = computed(() => {
  if (practiceMode.value === 'group') {
    // 分组模式：所有组在当前筛选下的词句总数之和
    return groupStats.value.reduce((sum, g) => sum + (g.size || 0), 0)
  }
  const matchType = (w) => typeFilter.value === 'all' || (w.type || 'word') === typeFilter.value
  let list = words.value.filter((w) => matchType(w) && matchMastery(w) && matchKeyword(w) && matchRemark(w))
  if (sourceMode.value === 'wrong') {
    const ids = new Set(wrongValid.value.map((w) => String(w.id)))
    list = list.filter((w) => ids.has(String(w.id)))
  }
  return list.length
})
function clearTypeFilter() {
  typeFilter.value = 'all'
  masteryLimit.value = null
  keywordFilters.value = []
  lastIndex.value = -1
  clearAutoTimer()
  next()
}

// ---- 弹层滚动：内部可滚动容器允许滚动，滚到边缘/非滚动区才阻止（防穿透且不锁内部滚动） ----
let layerTouchY = null
function onLayerTouchStart(e) {
  layerTouchY = e.touches && e.touches[0] ? e.touches[0].clientY : null
}
function onLayerMaskTouchmove(e) {
  const t = e.touches && e.touches[0]
  if (!t) return
  // 正在拖动选择文本（长按复制选择范围）→ 放行，避免阻止选择手柄拖动
  const sel = window.getSelection && window.getSelection()
  if (sel && !sel.isCollapsed) return
  const y = t.clientY
  const delta = layerTouchY === null ? 0 : y - layerTouchY
  layerTouchY = y
  const el = e.target
  // 找最近的可滚动祖先（弹层里的列表各不相同，用通用判断，避免漏掉某个列表把滚动口罩死）
  let scroller = null
  let node = el
  while (node && node !== document.body) {
    const cs = getComputedStyle(node)
    if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) { scroller = node; break }
    node = node.parentElement
  }
  if (scroller) {
    const st = scroller.scrollTop
    const sh = scroller.scrollHeight
    const ch = scroller.clientHeight
    const atTop = st <= 0
    const atBottom = st + ch >= sh - 1
    // 内部还有滚动余量 → 放行（不 preventDefault，保持内部滚动）
    if ((delta > 0 && !atTop) || (delta < 0 && !atBottom)) return
  }
  e.preventDefault()
}

const current = ref(null)

// ===== 当前题目的答题历史（公共组件 AnswerHistorySheet）=====
const showHistorySheet = ref(false)

// 跳到词句库并带上当前词句的英文，让列表按它筛选，方便逐条核对/修改
function openInLibrary() {
  if (!current.value) return
  const active = document.activeElement
  if (active && typeof active.blur === 'function') { try { active.blur() } catch (e) {} }
  if (showHistorySheet.value) showHistorySheet.value = false
  router.push({ path: '/library', query: { q: current.value.english } })
}
function openHistorySheet() {
  const active = document.activeElement
  if (active && typeof active.blur === 'function') { try { active.blur() } catch (e) {} }
  showHistorySheet.value = true
}
function closeHistorySheet() {
  showHistorySheet.value = false
}

// ===== 备注气泡：卡片左上角便签图标，点击后在图标下方以气泡展示当前词句的备注 =====
// 备注为空时不显示该图标
const hasRemark = computed(() => String(current.value?.remark || '').trim().length > 0)
const showRemarkBubble = ref(false)
function closeRemarkBubble() {
  showRemarkBubble.value = false
  document.removeEventListener('click', closeRemarkBubble)
}
function openRemarkBubble() {
  if (!hasRemark.value) return
  showRemarkBubble.value = true
  // 延迟挂载，避免本次点击立刻把气泡关掉
  document.removeEventListener('click', closeRemarkBubble)
  setTimeout(() => document.addEventListener('click', closeRemarkBubble), 0)
}
function toggleRemarkBubble() {
  if (showRemarkBubble.value) closeRemarkBubble()
  else openRemarkBubble()
}
// 换题/清空当前题时收起，避免残留上一题的备注
watch(current, () => closeRemarkBubble())

// 中文释义显示/隐藏（仅当前页面会话内跨题保持，刷新页面恢复显示）
const showChinese = ref(true)
function toggleChinese() {
  showChinese.value = !showChinese.value
}
// 中文为短语/句子时自适应缩小字号
const quizWordClass = computed(() => {
  const len = (current.value?.chinese || '').length
  if (len > 30) return 'xlong'
  if (len > 12) return 'long'
  return ''
})
const answer = ref('')
const result = ref(null) // null | 'correct' | 'wrong'
const revealed = ref(false) // 是否通过"显示答案"按钮作答
const isRedo = ref(false) // 是否处于重做模式（重做只记入答题历史：不算正式答对、不动错题本与背熟次数）
const answeredLock = ref(false) // 答对后等待发音播报期间锁定输入框
const aiChecking = ref(false) // 句子 AI 判定进行中，防重复提交
const lastIndex = ref(-1)
const answerInput = ref(null)
const focusEnabled = ref(false)
const answerFocus = ref(false) // 答案输入框聚焦态：有内容且聚焦时显示清空按钮
let autoTimer = null // 作答后自动切换下一题的定时器

// 今日统计与记录弹窗（computed：随 history 数据补全/变化自动重算，后台冻结恢复补数据后无需手动刷新）
const todayTick = ref(0) // 用于跨零点时刷新今日统计
const todayStats = computed(() => { void todayTick.value; return getTodayStats() })
const todayUnique = computed(() => { void todayTick.value; return getTodayUniqueStats() }) // 今日去重单词统计（重复单词只算一次）
const todayRecords = computed(() => { void todayTick.value; return getTodayRecords() })
const showRecordsModal = ref(false)
const modalTab = ref('correct') // 'all' | 'correct' | 'wrong'
let todayInterval = null

const threshold = computed(() => settings.value.masteryThreshold)
const hasWords = computed(() => words.value.length > 0)
// 错题本中仍有效的单词（自动清理词库中已删除的）
const wrongValid = computed(() => getValidWrongWords(words.value))
// 将错题本快照解析为词库中的单词对象
function resolveWord(item) {
  if (!item) return null
  if (item.id) {
    const byId = words.value.find((x) => String(x.id) === String(item.id))
    if (byId) return byId
  }
  return (
    words.value.find((x) => x.english.trim().toLowerCase() === item.english.trim().toLowerCase()) || null
  )
}
// 条件组匹配（含来源/类型/关键字/背熟上限），用于多选并集
function condGroupMatches(g, w, wrongIds) {
  if (g.sourceMode === 'wrong' && !wrongIds.has(String(w.id))) return false
  if ((g.typeFilter || 'all') !== 'all' && (w.type || 'word') !== g.typeFilter) return false
  const kw = (g.keywords || []).map((x) => String(x || '').trim()).filter(Boolean)
  if (kw.length) {
    const fields = [w.english, w.chinese, w.remark || '']
    if (!kw.some((k) => fields.some((f) => String(f || '').toLowerCase().includes(k.toLowerCase())))) return false
  }
  if (g.masteryLimit !== null && g.masteryLimit !== undefined && Number(w.count || 0) > Number(g.masteryLimit)) return false
  if ((g.remarkFilter || 'any') === 'none' && String(w.remark || '').trim()) return false
  return true
}
// 多选条件组：各组的「条件命中 ∩ 未背熟」并集
const condUnionPool = computed(() => {
  if (!isMultiCond.value) return null
  const wrongIds = new Set(wrongValid.value.map((w) => String(w.id)))
  const set = new Set()
  for (const g of selectedCondGroups.value) {
    for (const w of words.value) {
      if (isMastered(w)) continue
      if (!condGroupMatches(g, w, wrongIds)) continue
      set.add(String(w.id))
    }
  }
  return set
})
const selectedCondPoolCount = computed(() => (condUnionPool.value ? condUnionPool.value.size : 0))
// 出题池：随机模式 = 未背熟单词 ∩ 类型/关键字筛选；分组模式 = 所选组内未背熟 ∩ 类型/关键字筛选；错题本模式 = 错题本中且未背熟 ∩ 类型/关键字筛选（组内错题）
const available = computed(() => {
  if (practiceMode.value === 'condgroup' && isMultiCond.value) {
    const pool = condUnionPool.value || new Set()
    return words.value.filter((w) => pool.has(String(w.id)))
  }
  const matchType = (w) => typeFilter.value === 'all' || (w.type || 'word') === typeFilter.value
  let base
  if (practiceMode.value === 'group') {
    if (!selectedGroupId.value) return []
    const gid = String(selectedGroupId.value)
    base = words.value.filter((w) => String(w.groupId || '') === gid)
  } else {
    base = words.value
  }
  if (sourceMode.value === 'wrong') {
    const ids = new Set(base.map((w) => String(w.id)))
    return wrongValid.value
      .map((item) => resolveWord(item))
      .filter((w) => w && !isMastered(w) && matchType(w) && matchMastery(w) && matchKeyword(w) && matchRemark(w) && ids.has(String(w.id)))
  }
  return base.filter((w) => !isMastered(w) && matchType(w) && matchMastery(w) && matchKeyword(w) && matchRemark(w))
})
const allMastered = computed(() => hasWords.value && available.value.length === 0)
// 分组模式：尚未设置任何分组
const groupEmpty = computed(
  () =>
    (practiceMode.value === 'group' && !groups.value.length) ||
    (practiceMode.value === 'condgroup' && !condGroups.value.length)
)
// 筛选条件下无可用词句：筛选生效且出题池为空
const filterEmpty = computed(
  () =>
    (typeFilter.value !== 'all' || masteryLimit.value !== null || keywordFilters.value.length > 0 || remarkFilter.value === 'none') &&
    available.value.length === 0
)
// 错题本模式空状态：'empty'=错题本为空；'all-mastered'=错题本单词已全部背熟；null=正常
const wrongState = computed(() => {
  if (sourceMode.value !== 'wrong') return null
  if (!wrongValid.value.length) return 'empty'
  if (!available.value.length) return 'all-mastered'
  return null
})
const totalMastered = computed(() => words.value.filter((w) => isMastered(w)).length)
// 待练数：未背熟的单词总数
const pendingWords = computed(() => words.value.filter((w) => !isMastered(w)).length)
// 今日正确率（与"今日背诵"统计条同口径）
const accuracy = computed(() =>
  todayStats.value.total ? Math.round((todayStats.value.correct / todayStats.value.total) * 100) : 0
)
// 今日新背熟：今天答对过、且当前已背熟的去重单词数
const todayNewMastered = computed(() => {
  const seen = new Set()
  let count = 0
  for (const r of getTodayRecords()) {
    if (!r.correct) continue
    const key = r.english.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const w = words.value.find((x) => x.english.trim().toLowerCase() === key)
    if (w && isMastered(w)) count++
  }
  return count
})

function refreshToday() {
  // 统计均为 computed，通过 tick 触发重算（数据源 history 变化时也会自动重算）
  todayTick.value += 1
}

function pickIndex() {
  // 加权随机：熟练程度低的单词（背诵次数少）优先出现，且不立即重复上一题
  return weightedPickIndex(
    available.value.map((w) => w.count || 0),
    threshold.value,
    lastIndex.value
  )
}

function clearAutoTimer() {
  if (autoTimer) {
    clearTimeout(autoTimer)
    autoTimer = null
  }
}

// 分组模式：当前组背完自动切到下一组（按序号顺序，跳过无可用词的组；找不到返回 null）
function findNextGroupWithWords() {
  const ordered = [...groups.value].sort((a, b) => a.seq - b.seq)
  const curIdx = ordered.findIndex((g) => g.id === selectedGroupId.value)
  const matchType = (w) => typeFilter.value === 'all' || (w.type || 'word') === typeFilter.value
  const ids = new Set(
    words.value.filter((w) => !isMastered(w) && matchType(w)).map((w) => String(w.groupId || ''))
  )
  for (let i = curIdx + 1; i < ordered.length; i++) {
    if (ids.has(String(ordered[i].id))) return ordered[i]
  }
  return null
}

function focusInput(force = false) {
  if (!force && !focusEnabled.value) return
  const el = answerInput.value
  if (!el) return
  // 同步聚焦：必须在用户手势内执行，iOS 才会弹出键盘
  try { el.focus() } catch (e) {}
  // 兜底：等 Vue 更新 disabled 等属性后再聚焦一次
  nextTick(() => {
    const el2 = answerInput.value
    if (el2 && document.activeElement !== el2) {
      try { el2.focus() } catch (e) {}
    }
  })
}

// 句子答案的多行文本框：随内容自动增高，长句不再被挤成内部滚动导致首行看不到
function autoGrowAnswer(e) {
  const el = (e && e.target) || answerInput.value
  if (!el || el.tagName !== 'TEXTAREA') return
  el.style.height = 'auto'
  const vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || 600
  const max = Math.max(96, Math.round(vh * 0.34))
  const borderY = el.offsetHeight - el.clientHeight // box-sizing: border-box 下补上上下边框
  const full = el.scrollHeight + borderY
  el.style.height = Math.min(full, max) + 'px'
  el.style.overflowY = full > max ? 'auto' : 'hidden'
}

// 清空按钮、换题、更正等通过代码改 answer 时，同样重算高度（切题时缩回初始两行）
watch(answer, () => nextTick(() => autoGrowAnswer()))

function next() {
  // 普通换题受语音锁限制；指定词跳转（pendingWord）优先放行——用户明确要从详情弹框背诵该词，必须出题
  if (answeredLock.value && !pendingWord.value) return
  clearAutoTimer()
  answeredLock.value = false
  // 优先背诵指定词（从词句库/今日记录跳转）
  if (pendingWord.value) {
    const w = pendingWord.value
    pendingWord.value = null
    jumpedWordId.value = String(w.id)
    current.value = w
    answer.value = ''
    result.value = null
    revealed.value = false
    isRedo.value = false
    // 用过即清 query：避免之后从其他页面切回、或词库数据刷新时又被这条 query 重新出题，覆盖当前作答
    if (route.query.word || route.query.zh) router.replace({ path: '/practice' })
    // 跳转背诵不自动弹键盘：用户先看题，点击输入框或直接打字再聚焦（避免键盘弹出遮挡题目/打断布局）
    // 指定词跳转场景：出题后滚动到顶部看到题目（避免保留词句库/答题页旧滚动位置造成"空白"假象）
    requestAnimationFrame(() => {
      try { window.scrollTo(0, 0) } catch (e) {}
    })
    // 渲染层兜底（iOS WebKit 偶发灰白）：出题后若答题卡片不可见/高度异常，先强制重绘；
    // 仍不可见则自动重载恢复
    const ensureRenderVisible = () => {
      try {
        const qc = document.querySelector('.quiz-card')
        if (qc) {
          const r = qc.getBoundingClientRect()
          if (r.height <= 0 || r.top >= window.innerHeight || r.bottom <= 0) {
            qc.style.transform = 'translateZ(0)'
            void qc.offsetHeight
            qc.style.transform = ''
            window.dispatchEvent(new Event('resize'))
            setTimeout(() => { location.reload() }, 400)
          }
        }
      } catch (e) { /* ignore */ }
    }
    requestAnimationFrame(() => requestAnimationFrame(ensureRenderVisible))
    return
  }
  // 普通换题：跳转指定词的豁免结束，恢复按筛选/分组池出题
  jumpedWordId.value = null
  if (!available.value.length) {
    // 分组模式：当前组背完自动切到下一组（一组一组来背）
    if (practiceMode.value === 'group' && groups.value.length) {
      const nxt = findNextGroupWithWords()
      if (nxt) {
        selectedGroupId.value = nxt.id
        lastIndex.value = -1
        next()
        return
      }
    }
    current.value = null
    return
  }
  const idx = pickIndex()
  lastIndex.value = idx
  current.value = available.value[idx]
  answer.value = ''
  result.value = null
  revealed.value = false
  isRedo.value = false
  focusInput()
}

// 输入框禁用逻辑：答错禁输；答对且不自动跳才置灰；
// 答对且自动跳时保持可编辑，避免 iOS 上 disabled 失焦导致键盘收起
const inputDisabled = computed(() => {
  if (result.value === 'wrong') return true
  if (result.value === 'correct') return !settings.value.autoNext
  return false
})

// 短语/句子答错时：只着色"你写的"行（对齐到的词绿、多写/写错的词红、漏写的词以占位框补出）
// 参考答案行纯黑展示，仅用于阅读，不参与着色
const userLine = computed(() => {
  const empty = { items: [], missing: 0, extra: 0, blank: true }
  if (!current.value || result.value !== 'wrong' || current.value.type === 'word') return empty
  if (!String(answer.value || '').trim()) return empty
  const r = diffUserLine(current.value.english, answer.value, !!current.value.caseSensitive)
  return { ...r, blank: false }
})
// 只有"多写"或"漏写"（且不同时出现）才用双行对照；纯写错/拼错/替换仍用原来的单行着色
const useCompare = computed(() => {
  const u = userLine.value
  if (u.blank) return false
  return (u.missing > 0) !== (u.extra > 0)
})
// 老形式：参考答案单行着色（对上绿、写错红）
const diffResult = computed(() => {
  if (!current.value || result.value !== 'wrong' || current.value.type === 'word') return []
  if (useCompare.value) return []
  return diffAnswerWords(current.value.english, answer.value, !!current.value.caseSensitive)
})
// 逐词对比完全一致却仍判错（多为 AI 复核判定），给一句说明，避免"全绿却错"没头绪
const allMatched = computed(() => {
  const u = userLine.value
  return !u.blank && u.missing === 0 && u.extra === 0 && u.items.every((it) => it.ok)
})
const refTokens = computed(() => {
  if (!current.value || current.value.type === 'word') return []
  return displayTokensOf(current.value.english)
})

// 点击发音/查词按钮时保持输入框焦点（iOS 键盘不收起）：
// @mousedown.prevent 已阻止按钮抢焦点；这里再在手势内把焦点放回输入框
function refocusInput() {
  const el = answerInput.value
  if (el && document.activeElement !== el) {
    try { el.focus() } catch (e) {}
  }
}
function speakKeepFocus(word, type = 0, onDone = null, key = '') {
  speak(word, type, onDone, key)
  refocusInput()
}

function submit() {
  if (!current.value || !answer.value.trim()) return
  if (aiChecking.value) return // AI 判定进行中，防重复提交
  // 重做答对后，再次回车/go：进入下一题作答
  if (isRedo.value && result.value === 'correct') {
    skip()
    return
  }
  if (result.value) return
  // 判定：单词整串比较；短语/句子忽略标点与空白（含中文空格、多空格），仅逐词比较
  const isPhrase = current.value.type !== 'word'
  let isCorrect = isAnswerMatch(answer.value, current.value.english, !!current.value.caseSensitive, isPhrase)
  // 句子且本地判错时：用 AI 复核（处理缩写/全写、标点等差异导致的误判），失败或超时保留本地判定
  if (current.value.type === 'sentence' && !isCorrect) {
    const handle = async () => {
      aiChecking.value = true
      try {
        const r = await api.checkSentence(answer.value, current.value.english, current.value.chinese)
        if (r && typeof r.correct === 'boolean') isCorrect = r.correct
      } catch (e) {
        // AI 失败：保留本地判定结果
      } finally {
        aiChecking.value = false
      }
      afterCheck(isCorrect)
    }
    handle()
    return
  }
  afterCheck(isCorrect)
}

function afterCheck(isCorrect) {
  if (isRedo.value) {
    // 重做模式：不动 count、不移除/加入错题本；作答只写入答题历史（带 redo 标记，不计正式统计）
    result.value = isCorrect ? 'correct' : 'wrong'
    addRecord({
      chinese: current.value.chinese,
      english: current.value.english,
      pos: current.value.pos || '',
      type: current.value.type || 'word',
      correct: isCorrect,
      userAnswer: answer.value,
      redo: true,
    })
    // 语音播报期间锁定操作按钮（下一题/重做/提交等），播完再解锁
    answeredLock.value = true
    speak(current.value.english, current.value.type || 'word', () => {
      answeredLock.value = false
      focusInput()
    }, 'main')
    // 重做答对后停在当前题，等用户点"下一题"；答错也停在当前题
    clearAutoTimer()
    return
  }

  if (isCorrect) {
    incrementCount(current.value.id)
    removeWrong(current.value)
  } else {
    addWrong(current.value)
  }
  revealed.value = false
  const answeredWord = current.value.english

  addRecord({
    chinese: current.value.chinese,
    english: current.value.english,
    pos: current.value.pos || '',
    type: current.value.type || 'word',
    correct: isCorrect,
    userAnswer: answer.value,
  })
  refreshToday()

  clearAutoTimer()
  if (isCorrect) {
    // 答对：标记已作答（用于置灰作答控件），不显示"回答正确"文字提示
    result.value = 'correct'
    // 锁定输入，等正确发音播报完成后按设置决定是否自动切换下一题
    answeredLock.value = true
    speak(answeredWord, current.value.type || 'word', () => {
      answeredLock.value = false
      if (settings.value.autoNext) {
        next()
        focusInput()
      } else {
        focusInput()
      }
    }, 'main')
  } else {
    speak(answeredWord, current.value.type || 'word', null, 'main')
    result.value = 'wrong'
  }
}

async function skip() {
  // 未提交但输入框已有内容：先用微信风格确认框二次确认，避免误清空输入
  if (!result.value && answer.value.trim()) {
    const ok = await openConfirm('输入的内容还没提交，换一题会清空。确定换一题吗？')
    if (!ok) { refocusInput(); return }
  }
  clearAutoTimer()
  next()
}

// 播放发音（有道优先，失败回退百度 TTS，再失败回退系统 TTS）；onDone 为播放最终结束时回调（只触发一次）
let currentAudio = null
const audioPlaying = ref(false)
const playingKey = ref('') // 当前正在播放的按钮标识，独立控制动画
let audioDone = null
let doneTimer = null // 播放兜底定时器：iOS 上网络音频可能不触发 ended

function clearDoneTimer() {
  if (doneTimer) { clearTimeout(doneTimer); doneTimer = null }
}

function fireDone() {
  clearDoneTimer()
  playingKey.value = ''
  if (audioDone) {
    const fn = audioDone
    audioDone = null
    try { fn() } catch (e) {}
  }
}

// 按文本长度估算播放上限时长（秒），防止 ended 不触发时状态卡死
function estimateDuration(text) {
  return Math.max(10, Math.min(60, String(text || '').length * 0.3))
}

// 强制停止当前所有音频（Audio 对象 + 系统语音），防止旧音频残留叠加
function stopAudio() {
  try {
    if (currentAudio) {
      currentAudio.onended = null
      currentAudio.onpause = null
      currentAudio.onerror = null
      currentAudio.pause()
    }
  } catch (e) {}
  currentAudio = null
  try {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel()
  } catch (e) {}
}

// iOS 流式播放缓冲不足会触发 pause（并非播放结束），尝试自动恢复；真正播完由 ended / doneTimer 兜底复位
function resumeIfPaused() {
  if (!currentAudio || currentAudio.ended) return
  const d = currentAudio.duration
  const notFinished = !Number.isFinite(d) || currentAudio.currentTime < d - 0.5
  if (!notFinished) return
  setTimeout(() => {
    try { currentAudio && currentAudio.play().catch(() => {}) } catch (e) {}
  }, 250)
}

// 词句发音：先完整下载音频（fetch→blob）再本地播放，避免流式播放中途断、以及资源未就绪导致的误兜底二次请求；失败最多重试一次
// type：word/phrase/sentence，后端据此决定兜底（单词/短语→有道，句子→百度）
// 连点保护：playSeq 为"播放代次"，新点击立即中止上一轮下载并递增代次；
// 旧请求的下载完成后发现代次已过期则直接丢弃（不创建 Audio、不播放），保证同一时刻只有一次发音
let playSeq = 0
let playAbort = null
function playTts(text, onEnded, onFail, type = 'word') {
  // _ 时间戳防缓存：历史上句子响应曾被浏览器缓存（max-age=86400），URL 加随机参数强制绕过浏览器/任何缓存层，保证每次实时生成
  const url = `/api/tts?text=${encodeURIComponent(text)}&voice=${encodeURIComponent(settings.value.sentenceVoice)}&type=${encodeURIComponent(type)}&_=${Date.now()}`
  const seq = ++playSeq
  if (playAbort) playAbort.abort()
  const ac = new AbortController()
  playAbort = ac
  stopAudio()
  let tries = 0
  const attempt = () => {
    if (seq !== playSeq) return // 已被更新的点击取代，直接放弃
    tries++
    fetch(url, { signal: ac.signal })
      .then((r) => {
        if (!r.ok) throw new Error('http ' + r.status)
        return r.blob()
      })
      .then((blob) => {
        if (seq !== playSeq) return // 过期请求：不播放
        if (!blob || blob.size < 500) throw new Error('empty')
        const au = new Audio(URL.createObjectURL(blob))
        currentAudio = au
        au.onended = () => { URL.revokeObjectURL(url); onEnded && onEnded() }
        au.onerror = () => { URL.revokeObjectURL(url); onEnded && onEnded() }
        return au.play()
      })
      .catch((e) => {
        if (e && e.name === 'AbortError') return // 用户/系统主动停止（含被新点击取代），不重试
        if (seq !== playSeq) return // 过期请求的失败，不兜底
        if (tries < 2) setTimeout(attempt, 600)
        else onFail && onFail()
      })
  }
  attempt()
}

function speak(word, type = 'word', onDone = null, key = '') {
  if (!word) return
  // 防卡死：上次音频未正常结束（audioPlaying 残留 true）时，先停掉并消费旧回调，保证本次能正常播放
  if (audioPlaying.value) {
    stopAudio()
    audioPlaying.value = false
    fireDone()
  }
  if (onDone) audioDone = onDone
  const text = String(word).trim()
  // 兼容旧调用（type 传数字 0 时按文本推断）；否则按调用方传入的词句类型
  const wordType = type && typeof type === 'string' ? type : (/\s/.test(text) ? 'phrase' : 'word')
  audioPlaying.value = true
  playingKey.value = key
  stopAudio() // 先停掉任何残留音频，再播新的
  try {
    // 统一走本服务 /api/tts：豆包优先（每次实时调用），单词/短语失败后端回退有道，句子回退百度
    playTts(text, () => { audioPlaying.value = false; fireDone() }, () => speakViaSpeechSynthesis(text), wordType)
  } catch (e) {
    speakViaSpeechSynthesis(text)
  }
}

// 英音/美音发音（详情弹框）：有道 dictvoice type=1 英音、type=2 美音（以有道官方页面为准），失败兜底本服务
function speakAccent(word, accent, key = '') {
  if (!word || audioPlaying.value) return
  const text = String(word).trim()
  audioPlaying.value = true
  playingKey.value = key
  stopAudio()
  const type = accent === 'uk' ? 1 : 2
  const url = `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(text)}&type=${type}`
  currentAudio = new Audio(url)
  const done = () => { audioPlaying.value = false; if (playingKey.value === key) playingKey.value = '' }
  let fallbacked = false
  const once = () => {
    if (fallbacked) return
    fallbacked = true
    const u2 = `/api/tts?text=${encodeURIComponent(text)}&voice=${encodeURIComponent(settings.value.sentenceVoice)}`
    currentAudio = new Audio(u2)
    currentAudio.onended = done
    currentAudio.onpause = resumeIfPaused
    currentAudio.onerror = done
    currentAudio.play().catch(done)
  }
  currentAudio.onended = done
  currentAudio.onpause = resumeIfPaused
  currentAudio.onerror = once
  currentAudio.play().catch(once)
  // 兜底：iOS 上网络音频可能不触发 ended/pause，按时长上限强制收尾，防止 audioPlaying 残留导致答题卡死
  doneTimer = setTimeout(() => {
    stopAudio()
    if (audioPlaying.value) { audioPlaying.value = false; if (playingKey.value === key) playingKey.value = '' }
  }, estimateDuration(text) * 1000)
}

// 系统 TTS 朗读（保底）
function speakViaSpeechSynthesis(text) {
  if (!('speechSynthesis' in window)) { audioPlaying.value = false; fireDone(); return }
  try {
    stopAudio() // 停掉残留的 Audio 与旧语音，再播新的
    window.speechSynthesis.cancel()
    const u = new SpeechSynthesisUtterance(text)
    u.lang = 'en-US'
    u.rate = 1
    const voices = window.speechSynthesis.getVoices()
    const enVoice =
      voices.find((v) => /^en(-|_)?US/i.test(v.lang)) ||
      voices.find((v) => /^en/i.test(v.lang))
    if (enVoice) u.voice = enVoice
    u.onend = () => { audioPlaying.value = false; fireDone() }
    u.onerror = () => { audioPlaying.value = false; fireDone() }
    window.speechSynthesis.speak(u)
    doneTimer = setTimeout(() => {
      stopAudio()
      if (audioPlaying.value) { audioPlaying.value = false; fireDone() }
    }, estimateDuration(text) * 1000)
  } catch (e) {
    audioPlaying.value = false
    fireDone()
  }
}

// 例句中高亮当前单词（含常见词形变化）
function escapeHtml(s) {
  // 文本内容场景：不转义引号，避免后端已解码的引号被二次转义成 &quot;
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
// 判断候选词是否为词根 base 的常见词形变化（permit→permitted/permitting、stop→stopped、carry→carries）
function isFlection(word, base) {
  if (word === base) return true
  if (!base || base.length < 2 || word.length <= base.length) return false
  const suf = word.slice(base.length)
  // 必须同时以词根开头才算变形（避免 sheets 对 bring 截出 s 误判）
  // 'd'（过去式）不进通用后缀：仅词根以 e 结尾时才合法（like→liked），避免 an→and 这类误判
  if (word.startsWith(base) && ['s', 'es', 'ed', 'ing', "'s"].includes(suf)) return true
  if (base.endsWith('e') && word === base + 'd') return true
  // 词尾辅音双写 + ed/ing（permit→permitted）
  const last = base.slice(-1)
  if (/[bcdfghjklmnpqrstvwxyz]/.test(last) && word.startsWith(base + last)) {
    const suf2 = word.slice(base.length + 1)
    if (suf2 === 'ed' || suf2 === 'ing') return true
  }
  // 词根以 e 结尾（非 ee）：去 e + ing/ed/es（make→making、use→using）
  if (/[^e]e$/.test(base) && base.length > 2) {
    const stem = base.slice(0, -1)
    if (word === stem + 'ing' || word === stem + 'ed' || word === stem + 'es') return true
  }
  // 辅音+y → ies（carry→carries）
  if (/[bcdfghjklmnpqrstvwxyz]y$/.test(base) && word === base.slice(0, -1) + 'ies') return true
  return false
}
function highlightWord(word, sentence) {
  const esc = escapeHtml(sentence)
  // 短语拆词：dress up → [dress, up]，例句中任一词的变形都高亮
  const bases = String(word || '').trim().toLowerCase().split(/[^a-z0-9']+/).filter(Boolean)
  if (!bases.length) return esc
  try {
    // 不用 lookbehind（部分移动端浏览器不支持），前缀用捕获组保留
    const re = /([^a-zA-Z]|^)([A-Za-z]+(?:['’-][A-Za-z]+)*)(?![a-zA-Z])/gi
    return esc.replace(re, (m, prefix, wordPart) => {
      const low = wordPart.toLowerCase()
      if (bases.some((b) => isFlection(low, b))) {
        return `${prefix}<span class="sent-hl">${wordPart}</span>`
      }
      // 复合词（English-Nigerian、mother-in-law 等）：整个词未命中时拆成子词逐段判断，命中段单独高亮
      let rebuilt = ''
      for (const p of wordPart.split(/(['’-])/)) {
        if (/^[A-Za-z]+$/.test(p)) {
          const isHl = bases.some((b) => isFlection(p.toLowerCase(), b))
          rebuilt += isHl ? `<span class="sent-hl">${p}</span>` : p
        } else {
          rebuilt += p
        }
      }
      return prefix + rebuilt
    })
  } catch (e) {
    return esc
  }
}

// 把英文单词拆成可点击的词链接；hlWord 匹配的词额外高亮（短语按词根逐词匹配）
function wordify(text, hlWord, extraHl) {
  const bases = String(hlWord || '').trim().toLowerCase().split(/[^a-z0-9']+/).filter(Boolean)
  // extraHl：AI 返回的变体。单个词进 token 集合；多个词的片段整体高亮（如 "afraid of going out"）
  const extra = new Set()
  const phrases = []
  ;(Array.isArray(extraHl) ? extraHl : []).forEach((x) => {
    const raw = String(x || '').trim().toLowerCase()
    if (!raw) return
    if (/\s/.test(raw)) { if (!phrases.includes(raw)) phrases.push(raw); return }
    raw.split(/[^a-z0-9']+/).forEach((t) => { if (t) extra.add(t) })
  })
  // 短语（多词）时本地逐词匹配不可靠：the/to 这类虚词也会命中词根，导致例句前半段乱高亮
  // 所以短语完全以 AI 返回的片段为准，本地只在单词场景兜底
  const isPhraseWord = bases.length > 1
  // 逐词渲染（原逻辑）
  const renderWords = (segText) => {
    const esc = escapeHtml(segText)
    try {
      return esc.replace(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g, (m) => {
        const low = m.toLowerCase()
        const hitBase = (t) => (!isPhraseWord && bases.some((b) => isFlection(t, b))) || extra.has(t)
        if (hitBase(low)) {
          return `<span class="word-link sent-hl" data-word="${m}">${m}</span>`
        }
        // 复合词（English-Nigerian 等）：整体未命中时拆子词，命中段单独高亮（整词仍可点击查词）
        const pieces = m.split(/(['’-])/)
        if (!pieces.some((p) => /^[A-Za-z]+$/.test(p) && hitBase(p.toLowerCase()))) {
          return `<span class="word-link" data-word="${m}">${m}</span>`
        }
        let rebuilt = ''
        for (const p of pieces) {
          if (/^[A-Za-z]+$/.test(p)) {
            rebuilt += hitBase(p.toLowerCase()) ? `<span class="sent-hl">${p}</span>` : p
          } else {
            rebuilt += p
          }
        }
        return `<span class="word-link" data-word="${m}">${rebuilt}</span>`
      })
    } catch (e) { return esc }
  }
  // 先把 AI 识别出的短语片段整体切出，整体高亮（内部不再拆成单字）
  if (!phrases.length) return renderWords(text)
  const pattern = phrases
    .map((p) => p.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'))
    .join('|')
  const re = new RegExp(pattern, 'gi')
  let out = ''
  let last = 0
  let mm
  while ((mm = re.exec(text)) !== null) {
    if (mm.index > last) out += renderWords(text.slice(last, mm.index))
    out += `<span class="word-link sent-hl" data-word="${escapeHtml(mm[0])}">${escapeHtml(mm[0])}</span>`
    last = mm.index + mm[0].length
    if (mm.index === re.lastIndex) re.lastIndex++
  }
  if (last < text.length) out += renderWords(text.slice(last))
  return out
}

// AI 词形补全：单词语境本地未命中才调 AI；短语逐词命中不等于短语成立（be afraid of doing → afraid of going out），一律交给 AI 识别片段
const flectionCache = new Map()
function fillAiFlections(data, word) {
  if (!data || !Array.isArray(data.sentences) || !data.sentences.length || !word) return
  const bases = String(word).trim().toLowerCase().split(/[^a-z0-9']+/).filter(Boolean)
  if (!bases.length) return
  const isPhrase = bases.length > 1
  for (const s of data.sentences) {
    if (s.aiHlDone || s.aiHl) continue
    s.aiHlDone = true
    const toks = String(s.en || '').match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) || []
    // 单个单词：本地规则已命中就不需要 AI
    if (!isPhrase && toks.some((m) => bases.some((b) => isFlection(m.toLowerCase(), b)))) continue
    const key = String(word).trim().toLowerCase() + '|' + s.en
    const cached = flectionCache.get(key)
    if (cached) { s.aiHl = cached; continue }
    api.matchFlection(String(word).trim(), s.en)
      .then((j) => {
        // 保留 AI 返回的原始片段（可能是 "afraid of going out" 这样的多词短语）
        const matched = (Array.isArray(j && j.matched) ? j.matched : []).map((x) => String(x).trim()).filter(Boolean)
        flectionCache.set(key, matched)
        s.aiHl = matched
      })
      .catch(() => {})
  }
}

// 正确答案单词点击：弹气泡查询，并保持答题输入框焦点（键盘不收起）
function onAnswerWordClick(e) {
  onDictTextClick(e)
  refocusInput()
}

// 例句/词形变化点击事件委托：点中词链接则弹气泡查询
function onDictTextClick(e) {
  const el = e.target && e.target.closest ? e.target.closest('.word-link') : null
  if (!el) return
  const w = el.getAttribute('data-word')
  if (w) openWordBubble(w, el)
}

// 单词气泡查询（微信风格小卡片，定位在单词上方 10px，带指向箭头）
const wordBubble = ref(null)
const wbEl = ref(null)
function closeWordBubble() {
  wordBubble.value = null
  document.removeEventListener('click', closeWordBubble)
}
function placeBubble(rect) {
  const b = wordBubble.value
  if (!b || !rect) return
  const wb = wbEl.value
  const h = wb ? wb.offsetHeight : 180
  let top = rect.top - h - 10
  b.flip = false
  if (top < 8) {
    top = rect.bottom + 10
    b.flip = true
  }
  b.top = top
  const center = rect.left + rect.width / 2
  let arrowLeft = center - b.left - 6
  arrowLeft = Math.max(12, Math.min(arrowLeft, b.width - 18))
  b.arrowLeft = arrowLeft
  b.ready = true
}
async function openWordBubble(word, el) {
  if (!word || !el) return
  const rect = el.getBoundingClientRect()
  const width = Math.min(340, window.innerWidth * 0.88)
  let left = rect.left + rect.width / 2 - width / 2
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8))
  wordBubble.value = { word, data: null, loading: true, error: null, top: 0, left, width, arrowLeft: 50, flip: false, ready: false }
  nextTick(() => placeBubble(rect))
  document.removeEventListener('click', closeWordBubble)
  setTimeout(() => document.addEventListener('click', closeWordBubble), 0)
  try {
    const res = await fetch(`/api/dict?word=${encodeURIComponent(word.trim().toLowerCase())}`)
    if (!res.ok) {
      const j = await res.json().catch(() => ({}))
      throw new Error(j.error || '查询失败')
    }
    wordBubble.value.data = await res.json()
  } catch (err) {
    wordBubble.value.error = err.message || '查询失败，请稍后重试'
  } finally {
    wordBubble.value.loading = false
    nextTick(() => placeBubble(rect))
  }
}
// 朗读例句（走本服务 /api/tts，豆包发音，完整下载后本地播放）
function speakSentence(sentence, key = '') {
  if (!sentence) return
  audioPlaying.value = true
  playingKey.value = key
  playTts(String(sentence).trim(), () => {
    audioPlaying.value = false
    if (playingKey.value === key) playingKey.value = ''
  }, () => {
    audioPlaying.value = false
    if (playingKey.value === key) playingKey.value = ''
  })
}

// ===== 词典查询弹窗（有道词典接口） =====
const dictModal = ref(null) // { word, data, loading, error }
// 把用户录入的关联词句插到详情弹框：相关短语放 data.phrases（例句区块上方），例句插到有道例句最前
function prependExampleSentences(data, wordText) {
  if (!data) return
  const cur = words.value.find((w) => w.english.trim().toLowerCase() === String(wordText).trim().toLowerCase())
  if (!cur) return
  // 优先取多例句关联；兼容旧的单 exampleId
  let exs = (cur.examples && cur.examples.length) ? cur.examples : []
  if (!exs.length && cur.exampleId) {
    const old = words.value.find((x) => Number(x.id) === Number(cur.exampleId) && x.type === 'sentence')
    if (old) exs = [old]
  }
  if (!exs.length) return
  // 相关短语 → data.phrases（展示在例句上方）
  const phrases = exs.filter((x) => x && x.type === 'phrase' && x.english)
  if (phrases.length) {
    if (!Array.isArray(data.phrases)) data.phrases = []
    for (let i = phrases.length - 1; i >= 0; i--) {
      if (!data.phrases.some((p) => p.en === phrases[i].english)) {
        data.phrases.unshift({ en: phrases[i].english, zh: phrases[i].chinese, manual: true })
      }
    }
  }
  // 例句 → data.sentences 最前
  const sentences = exs.filter((x) => x && x.type === 'sentence' && x.english) // 只放句子进例句区块，关联的单词/短语不进
  // 手动添加的例句按最后修改时间倒序（越近越靠前）；老数据无 updatedAt 时按关联顺序倒排（最近关联的在前）
  const hasTime = sentences.some((x) => (x.updatedAt || 0) > 0)
  if (hasTime) sentences.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  else sentences.reverse()
  if (sentences.length) {
    if (!Array.isArray(data.sentences)) data.sentences = []
    for (let i = sentences.length - 1; i >= 0; i--) {
      if (!data.sentences.some((s) => s.en === sentences[i].english)) {
        data.sentences.unshift({ en: sentences[i].english, zh: sentences[i].chinese, manual: true })
      }
    }
  }
}

// 详情弹框：复制标题（优先 Clipboard API，失败降级隐藏 textarea + execCommand，兼容 iOS）
const copyDone = ref(false)
let copyDoneTimer = null
function copyDictTitle() {
  const text = dictModal.value?.word || ''
  if (!text) return
  const done = () => {
    copyDone.value = true
    clearTimeout(copyDoneTimer)
    copyDoneTimer = setTimeout(() => (copyDone.value = false), 1500)
  }
  const fallback = () => {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
      document.body.appendChild(ta)
      ta.focus()
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      if (ok) done()
    } catch (e) {}
  }
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(fallback)
  } else {
    fallback()
  }
}

async function lookupWord(word, type = 'word') {
  if (!word) return
  // 打开详情弹框：收起键盘，避免弹框被键盘遮挡
  const el = answerInput.value
  if (el && document.activeElement === el) {
    try { el.blur() } catch (e) {}
  }
  dictModal.value = { word, type, data: null, loading: true, error: null }
  try {
    const res = await fetch(`/api/dict?word=${encodeURIComponent(word.trim().toLowerCase())}`)
    if (!res.ok) {
      const j = await res.json().catch(() => ({}))
      throw new Error(j.error || '查询失败')
    }
    dictModal.value.data = await res.json()
    prependExampleSentences(dictModal.value.data, word)
    fillAiFlections(dictModal.value.data, word)
    // 备注：本地词句库有则挂到弹框数据（有才显示）
    const local = words.value.find((x) => String(x.english || '').trim().toLowerCase() === String(word).trim().toLowerCase())
    if (local && String(local.remark || '').trim()) dictModal.value.data.remark = String(local.remark).trim()
  } catch (e) {
    dictModal.value.error = e.message || '查询失败，请稍后重试'
  } finally {
    dictModal.value.loading = false
  }
}
function closeDict() {
  dictModal.value = null
  // 关闭查词弹框后：等弹框移除，再聚焦答题输入框，并滚动保证输入框不被键盘遮盖
  nextTick(() => {
    const el = answerInput.value
    if (!el) return
    try { el.focus() } catch (e) {}
    // 等 iOS 键盘弹出动画结束（约 300ms+）后再滚动，避免被二次挤压
    setTimeout(() => {
      try {
        el.focus()
        if (el.setSelectionRange) el.setSelectionRange(el.value.length, el.value.length)
      } catch (e) {}
      // 手动滚动：让元素底边不越过视口下半区，多行文本框也不会被键盘盖住
      const r = el.getBoundingClientRect()
      const vh = window.innerHeight || document.documentElement.clientHeight
      const safeBottom = vh * 0.5
      if (r.top < 0) window.scrollBy(0, r.top - 20)
      else if (r.bottom > safeBottom) window.scrollBy(0, r.bottom - safeBottom)
    }, 400)
  })
}

// 更正当前词句：跳转词句库并自动筛选出当前词句进入编辑态
// 注意参数名用 editWord（不用 word）：PracticeView 有 watch(route.query.word) 会误触发换题
function goEditCurrent() {
  if (!current.value) return
  const el = answerInput.value
  if (el && document.activeElement === el) {
    try { el.blur() } catch (e) {}
  }
  router.push({ path: '/library', query: { editWord: current.value.english } })
}

// 弹窗打开时禁止背景滚动（iOS 全版本可靠的 body 滚动锁）
let dictScrollY = 0
watch(dictModal, (val) => {
  if (val) {
    dictScrollY = window.scrollY
    document.body.style.position = 'fixed'
    document.body.style.top = `-${dictScrollY}px`
    document.body.style.left = '0'
    document.body.style.right = '0'
    document.body.style.width = '100%'
  } else {
    document.body.style.position = ''
    document.body.style.top = ''
    document.body.style.left = ''
    document.body.style.right = ''
    document.body.style.width = ''
    window.scrollTo(0, dictScrollY)
  }
})

// 答错后重做当前题：清空答案与判定，重新聚焦输入框
function redo() {
  if (!current.value) return
  clearAutoTimer()
  answer.value = ''
  result.value = null
  revealed.value = false
  isRedo.value = true
  focusInput()
}

// 显示正确答案：该题按答错处理（计入错题本与当日错误记录、不累计背诵次数）
function revealAnswer() {
  if (!current.value || result.value) return
  result.value = 'wrong'
  revealed.value = true
  addWrong(current.value)
  addRecord({
    chinese: current.value.chinese,
    english: current.value.english,
    pos: current.value.pos || '',
    type: current.value.type || 'word',
    correct: false,
    userAnswer: '',
  })
  refreshToday()
  speak(current.value.english, current.value.type || 'word', null, 'main')
}

// 切换出题来源
function setSource(mode) {
  if (mode === sourceMode.value) return
  sourceMode.value = mode
  lastIndex.value = -1
  clearAutoTimer()
  next()
}

// ===== 背诵模式切换（随机 / 条件分组 / 简易分组） =====
function setMode(m) {
  if (practiceMode.value === m) return
  const prev = practiceMode.value
  practiceMode.value = m
  lastIndex.value = -1
  clearAutoTimer()
  answeredLock.value = false // 模式切换：解除语音锁，避免上一模式提交后锁题导致旧题残留
  // 模式切换：解除语音锁。否则上一模式提交/显示答案后语音播放期间（answeredLock=true），
  // 下方 next() 会被锁直接 return，current 残留上一模式旧题（如随机背的 festival 出现在条件背）
  answeredLock.value = false
  result.value = null
  revealed.value = false
  isRedo.value = false
  // 从条件分组切走：清掉组条件填充的筛选，避免残留锁定条件影响其他模式
  if (prev === 'condgroup' && m !== 'condgroup') {
    sourceMode.value = 'all'
    typeFilter.value = 'all'
    masteryLimit.value = null
    draftMasteryLimit.value = ''
    keywordFilters.value = []
    remarkFilter.value = 'any'
    draftRemarkFilter.value = 'any'
  }
  if (m === 'group') {
    if (!groups.value.length) {
      current.value = null
      result.value = null
      openGroupModal()
      return
    }
    if (!selectedGroupId.value || !groups.value.some((g) => g.id === selectedGroupId.value)) {
      selectedGroupId.value = groups.value[0].id
    }
  }
  if (m === 'condgroup') {
    if (!condGroups.value.length) {
      current.value = null
      result.value = null
      openCondGroupModal()
      return
    }
    const validCondIds = selectedCondGroupIds.value.filter((id) => condGroups.value.some((g) => Number(g.id) === Number(id)))
    if (!validCondIds.length && !selectionKnown) {
      // 后台恢复首包还没回来：记忆未确认时先不兜底，等记忆回包后再决定，避免"第一组"覆盖后端记忆
      current.value = null
      result.value = null
      loadSelection().finally(async () => {
        await loadCondGroups()
        if (!current.value) next()
      })
      return
    }
    selectedCondGroupIds.value = validCondIds.length ? validCondIds : [condGroups.value[0].id]
    if (selectedCondGroupIds.value.length === 1) {
      const g = condGroups.value.find((x) => Number(x.id) === Number(selectedCondGroupIds.value[0]))
      if (g) applyCondGroupFilters(g)
    }
  }
  next()
}
// 分组下拉切换（微信风格底部选择面板）
const showGroupPicker = ref(false)
const selectedGroup = computed(() => groups.value.find((g) => g.id === selectedGroupId.value) || null)
// 条件分组下拉切换
const showCondGroupPicker = ref(false)
const selectedCondGroup = computed(
  () => condGroups.value.find((g) => Number(g.id) === Number(selectedCondGroupId.value)) || null
)
const selectedCondGroups = computed(() =>
  condGroups.value.filter((g) => selectedCondGroupIds.value.some((id) => Number(id) === Number(g.id)))
)
function openCondGroupPicker() {
  draftCondIds.value = [...selectedCondGroupIds.value]
  showCondGroupPicker.value = true
}
// 微信风格多选：点一项切换勾选，不关闭面板
function toggleCondPick(g) {
  const id = Number(g.id)
  const i = draftCondIds.value.findIndex((x) => Number(x) === id)
  if (i >= 0) {
    if (draftCondIds.value.length === 1) return // 至少保留一个分组
    draftCondIds.value.splice(i, 1)
  } else {
    draftCondIds.value.push(id)
  }
}
function cancelCondPick() {
  showCondGroupPicker.value = false
}
function confirmCondPick() {
  if (!draftCondIds.value.length) return
  showCondGroupPicker.value = false
  selectedCondGroupIds.value = [...draftCondIds.value]
  saveCondSelection()
  if (selectedCondGroupIds.value.length === 1) {
    const g = condGroups.value.find((x) => Number(x.id) === Number(selectedCondGroupIds.value[0]))
    if (g) applyCondGroupFilters(g)
  } else {
    // 多选：出题池按各组条件并集计算，UI 筛选置默认
    sourceMode.value = 'all'
    typeFilter.value = 'all'
    masteryLimit.value = null
    keywordFilters.value = []
  }
  lastIndex.value = -1
  clearAutoTimer()
  current.value = null
  result.value = null
  answer.value = ''
  next()
}
// 类型/关键字过滤后的组统计：组选择器与选择弹层的"已背熟 x/xxx"随当前筛选条件实时变化
const groupStats = computed(() => {
  const matchType = (w) => typeFilter.value === 'all' || (w.type || 'word') === typeFilter.value
  // 仅错题本来源：只统计组内错题本中的词句
  const wrongIds =
    sourceMode.value === 'wrong' ? new Set(wrongValid.value.map((w) => String(w.id))) : null
  return groups.value.map((g) => {
    let list = words.value.filter(
      (w) => String(w.groupId || '') === String(g.id) && matchType(w) && matchKeyword(w) && matchRemark(w)
    )
    if (wrongIds) list = list.filter((w) => wrongIds.has(String(w.id)))
    return { ...g, size: list.length, mastered: list.filter((w) => isMastered(w)).length }
  })
})
const selectedGroupStats = computed(
  () => groupStats.value.find((g) => g.id === selectedGroupId.value) || null
)
function pickGroup(g) {
  showGroupPicker.value = false
  if (!g || g.id === selectedGroupId.value) return
  selectedGroupId.value = g.id
  api.saveSelection({ groupId: g.id }).catch(() => {})
  lastIndex.value = -1
  clearAutoTimer()
  current.value = null
  result.value = null
  answer.value = ''
  next()
}

// ===== 分组设置弹框 =====
function openGroupModal() {
  // 按 seq 排序后再拷贝：拖动排序保存后重开面板仍按新顺序
  draftGroups.value = [...groups.value]
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
    .map((g) => ({ id: g.id, name: g.name, seq: g.seq, size: g.size, mastered: g.mastered }))
  groupError.value = ''
  showGroupModal.value = true
}

// ===== 条件分组设置弹框（列表 + 新增/编辑 + 删除） =====
function openCondGroupModal() {
  condGroupError.value = ''
  condEditing.value = null
  showCondGroupModal.value = true
}
function closeCondGroupModal() {
  showCondGroupModal.value = false
  condEditing.value = null
}
function startCreateCondGroup() {
  const maxSeq = condGroups.value.reduce((a, g) => Math.max(a, Number(g.seq) || 0), 0)
  condEditing.value = {
    id: null,
    name: '',
    seq: maxSeq + 1,
    sourceMode: 'all',
    typeFilter: 'all',
    masteryLimit: null,
    keywords: [''],
    remarkFilter: 'any',
  }
  condGroupError.value = ''
}
function startEditCondGroup(g) {
  condEditing.value = {
    id: g.id,
    name: g.name,
    seq: g.seq,
    sourceMode: g.sourceMode,
    typeFilter: g.typeFilter,
    masteryLimit: g.masteryLimit === null || g.masteryLimit === undefined ? null : Number(g.masteryLimit),
    keywords: Array.isArray(g.keywords) && g.keywords.length ? [...g.keywords] : [''],
    remarkFilter: g.remarkFilter === 'none' ? 'none' : 'any',
  }
  condGroupError.value = ''
}
// 条件组背熟次数输入：保留原值（负数/超阈值留到保存时明确提示，不静默清空）
function onCondMasteryInput(v) {
  const raw = String(v ?? '').trim()
  condEditing.value.masteryLimit = raw === '' ? null : raw
  condGroupError.value = ''
}
function addCondKwRow() {
  if (condEditing.value.keywords.length >= 50) return
  condEditing.value.keywords.push('')
}
function removeCondKwRow(i) {
  condEditing.value.keywords.splice(i, 1)
  if (!condEditing.value.keywords.length) condEditing.value.keywords = ['']
}
let lastCondSaveAt = 0
// 新建条件分组后置顶：把新组排到第 1 位，其余组保持原有相对顺序
async function pinNewCondGroupTop(newId) {
  if (!newId) return
  const others = condGroups.value
    .filter((g) => Number(g.id) !== Number(newId))
    .slice()
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0) || Number(a.id) - Number(b.id))
    .map((g) => Number(g.id))
  try {
    await api.reorderCondGroups([Number(newId), ...others])
  } catch (e) {}
}

async function saveCondGroup() {
  const now = Date.now()
  if (now - lastCondSaveAt < 400) return
  lastCondSaveAt = now
  const e = condEditing.value
  if (!e) return
  const mv = validateMastery(e.masteryLimit)
  if (!mv.ok) {
    condGroupError.value = mv.error
    return
  }
  const payload = {
    name: e.name.trim(),
    seq: Number(e.seq) || 0,
    sourceMode: e.sourceMode,
    typeFilter: e.typeFilter,
    masteryLimit: mv.value,
    keywords: e.keywords.map((k) => (k || '').trim()).filter(Boolean),
    remarkFilter: e.remarkFilter === 'none' ? 'none' : 'any',
  }
  if (!payload.name) {
    condGroupError.value = '请填写分组名称'
    return
  }
  try {
    if (e.id) {
      await api.updateCondGroup(e.id, payload)
    } else {
      const created = await api.createCondGroup(payload)
      await pinNewCondGroupTop(created && created.id)
    }
    await loadCondGroups()
    // 编辑的是当前选中组：同步应用新条件
    if (!isMultiCond.value && selectedCondGroupId.value && String(e.id) === String(selectedCondGroupId.value)) {
      const g = condGroups.value.find((x) => String(x.id) === String(selectedCondGroupId.value))
      if (g) applyCondGroupFilters(g)
    }
    condEditing.value = null
    // touchstart 提交不走默认失焦，成功后主动收起软键盘
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
    if (practiceMode.value === 'condgroup' && !current.value) next()
  } catch (err) {
    condGroupError.value = err?.message || '保存失败，请重试'
  }
}
async function deleteCondGroup(g) {
  if (!(await openConfirm(`确定删除条件分组「${g.name}」吗？`))) return
  try {
    await api.deleteCondGroup(g.id)
    await loadCondGroups()
    selectedCondGroupIds.value = selectedCondGroupIds.value.filter((id) => String(id) !== String(g.id))
    if (!selectedCondGroupIds.value.length) selectedCondGroupIds.value = condGroups.value[0] ? [condGroups.value[0].id] : []
    saveCondSelection()
    if (selectedCondGroupIds.value.length === 1) {
      applyCondGroupFilters(condGroups.value[0])
    } else {
      sourceMode.value = 'all'
      typeFilter.value = 'all'
      keywordFilters.value = []
    }
    if (practiceMode.value === 'condgroup' && !current.value) next()
  } catch (err) {
    condGroupError.value = err?.message || '删除失败，请重试'
  }
}
function closeGroupModal() {
  showGroupModal.value = false
}
function addGroupDraft() {
  const used = draftGroups.value.reduce((a, g) => a + (Number(g.size) || 0), 0)
  const size = Math.max(0, groupTotal.value - used)
  draftGroups.value.push({ id: null, name: '组' + (draftGroups.value.length + 1), seq: draftGroups.value.length + 1, size, mastered: 0 })
}
function removeGroupDraft(idx) {
  const g = draftGroups.value[idx]
  draftGroups.value.splice(idx, 1)
  // 被删组的数量随机分摊到其他组（保持总和 = 词库总数）
  if (g && Number(g.size) > 0 && draftGroups.value.length) {
    for (let i = 0; i < Number(g.size); i++) {
      const t = draftGroups.value[Math.floor(Math.random() * draftGroups.value.length)]
      t.size = (Number(t.size) || 0) + 1
    }
  }
  draftGroups.value.forEach((x, i) => (x.seq = i + 1))
}
const draftAssigned = computed(() => draftGroups.value.reduce((a, g) => a + (Number(g.size) || 0), 0))
const draftValid = computed(
  () =>
    draftGroups.value.length > 0 &&
    draftAssigned.value === groupTotal.value &&
    draftGroups.value.every(
      (g) => String(g.name || '').trim() && Number.isFinite(Number(g.size)) && Number(g.size) >= 0
    )
)
async function saveGroupsDraft() {
  if (!draftValid.value) return
  try {
    // 按用户设定的序号排序保存（决定背诵组出现顺序）
    const ordered = [...draftGroups.value].sort((a, b) => a.seq - b.seq)
    const r = await api.saveGroups(
      ordered.map((g) => ({ id: g.id, name: String(g.name).trim(), seq: g.seq, size: Number(g.size) }))
    )
    groups.value = r.groups
    if (!selectedGroupId.value || !groups.value.some((g) => g.id === selectedGroupId.value)) {
      selectedGroupId.value = groups.value[0]?.id || null
    }
    // 重新拉取 state：让 words 携带最新的 groupId，出题池才能匹配到组内词
    try {
      const st = await api.getState()
      if (st && Array.isArray(st.words)) loadState(st)
    } catch (e) {}
    showGroupModal.value = false
    lastIndex.value = -1
    clearAutoTimer()
    next()
  } catch (e) {
    groupError.value = e.message || '保存失败'
  }
}

// 重新分配：保持各组数量不变，把词库词句打散随机重新分到各组（立即生效）
async function reshuffleGroups() {
  if (reshuffling.value) return
  const ok = await openConfirm('会先把词库词句打散再按各组数量重新分配，各组数量不变；当前未保存的名称/数量修改会被覆盖。确定重新分配吗？')
  if (!ok) return
  reshuffling.value = true
  try {
    const r = await api.reshuffleGroups()
    groups.value = r.groups || []
    draftGroups.value = (r.groups || []).map((g) => ({ id: g.id, name: g.name, seq: g.seq, size: g.size, mastered: g.mastered }))
    groupError.value = ''
    // 刷新 words 的 groupId，出题池与组进度同步
    try {
      const st = await api.getState()
      if (st && Array.isArray(st.words)) loadState(st)
    } catch (e) {}
    lastIndex.value = -1
    clearAutoTimer()
    next()
    flashReshuffled()
    showToast(`已重新分配 ${r.total || 0} 条词句到 ${(r.groups || []).length} 个组（各组数量不变，组内内容已打散）`)
  } catch (e) {
    groupError.value = e.message || '重新分配失败'
    showToast(e.message || '重新分配失败')
  } finally {
    reshuffling.value = false
  }
}

// 打开今日记录弹窗（正确/错误）
function openRecords(tab) {
  refreshToday()
  modalTab.value = tab
  showRecordsModal.value = true
}

function closeRecords() {
  showRecordsModal.value = false
}

const modalRecords = computed(() => {
  const recs = todayRecords.value
  if (modalTab.value === 'correct') return recs.filter((r) => r.correct)
  if (modalTab.value === 'wrong') return recs.filter((r) => !r.correct)
  return recs
})

// 跳转背诵指定单词（来自词句库/今日背诵记录的"背诵"按钮）
// 带上中文/类型：词句库里的英文可能被改过，仅按英文精确匹配会失败并退化成随机出题
function goPractice(r) {
  const word = typeof r === 'string' ? r : (r && r.english)
  if (!word) return
  closeRecords()
  const query = { word }
  if (r && typeof r === 'object') {
    if (r.chinese) query.zh = r.chinese
    if (r.type) query.type = r.type
  }
  router.push({ path: '/practice', query })
}

// 英文/中文比较用的归一化：全角弯引号统一成直引号、合并空白、忽略大小写
function normEnText(s) {
  return String(s || '')
    .replace(/[\u2018\u2019\u02bc`\u00b4]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}
function normZhText(s) {
  return String(s || '').replace(/[\s\u3000]+/g, '').trim()
}
function stripEndPunct(s) {
  return s.replace(/[.?!,;:\u3002\uff1f\uff01\uff0c\uff1b\uff1a]+$/g, '')
}

// 从路由 query 定位要背诵的词句：
// ① 英文精确匹配（同英文多条时优先中文/类型一致的）② 英文未命中则退到中文精确匹配
// ③ 再去掉句末标点比较一次（词句库编辑时只改了结尾符号的情况）
function findWordForJump(q, qz, qt) {
  const list = words.value || []
  if (!list.length) return null
  const typeKey = qt ? String(qt) : ''
  const en = normEnText(q)
  const nz = normZhText(qz)

  let cands = list.filter((x) => normEnText(x.english) === en)
  if (cands.length) {
    if (nz) {
      const sameZh = cands.filter((x) => normZhText(x.chinese) === nz)
      if (sameZh.length) return sameZh[0]
    }
    if (typeKey) {
      const sameType = cands.find((x) => String(x.type || 'word') === typeKey)
      if (sameType) return sameType
    }
    return cands[0]
  }

  if (nz) {
    const byZh = list.filter((x) => normZhText(x.chinese) === nz)
    if (byZh.length) {
      if (typeKey) {
        const sameType = byZh.find((x) => String(x.type || 'word') === typeKey)
        if (sameType) return sameType
      }
      return byZh[0]
    }
  }

  const bare = stripEndPunct(en)
  if (bare) {
    cands = list.filter((x) => {
      const e = normEnText(x.english)
      return stripEndPunct(e) === bare && (!nz || normZhText(x.chinese) === nz)
    })
    if (cands.length) return cands[0]
  }
  return null
}

// 从路由 query 解析指定背诵词
function setPendingFromQuery() {
  const q = route.query.word
  const qz = route.query.zh
  if (!q && !qz) return
  // 跳转背诵指定词：清空筛选条件（类型/来源/关键字），分组模式与所选组保留
  typeFilter.value = 'all'
  sourceMode.value = 'all'
  keywordFilters.value = []
  const w = findWordForJump(q, qz, route.query.type)
  if (w) pendingWord.value = w
  else showToast('原词句在词句库中已改动，没找到对应条目')
}

// 全局键盘：Ctrl+P 朗读 / Ctrl+↓ 下一题 / Ctrl+Shift+A 显示答案 / Ctrl+Q 查词详情 / Ctrl+R 重做 / Ctrl+Enter 提交
// Alt 组合为 Ctrl 组合的并列备选（Alt+P / Alt+↓ / Alt+Shift+A / Alt+Q / Alt+R / Alt+Enter）；字母键用 code 判断，避免 Mac 上 Alt 产生特殊字符
function onGlobalKeydown(e) {
  const key = (e.key || '').toLowerCase()
  const code = e.code || ''
  const ctrl = e.ctrlKey || e.metaKey
  const altOnly = e.altKey && !ctrl
  // Esc：关闭查词弹框 / 单词气泡
  if (e.key === 'Escape') {
    if (dictModal.value) closeDict()
    else if (wordBubble.value) closeWordBubble()
    else if (showRemarkBubble.value) closeRemarkBubble()
    return
  }
  // 下一题：Ctrl+↓ 或 Alt+↓（阻止页面滚动）
  if ((ctrl && e.key === 'ArrowDown') || (altOnly && !e.shiftKey && e.key === 'ArrowDown')) {
    e.preventDefault()
    next()
    return
  }
  // Ctrl+A：恢复浏览器默认的全选行为（不拦截）
  // 显示答案：Ctrl+Shift+A 或 Alt+Shift+A（与 Ctrl+A 全选区分，Answer 首字母）
  if (((ctrl && e.shiftKey) || (altOnly && e.shiftKey)) && (key === 'a' || code === 'KeyA')) {
    e.preventDefault()
    revealAnswer()
    return
  }
  // 查词：Ctrl+Q 或 Alt+Q（阻止浏览器默认行为）
  if ((ctrl && key === 'q') || (altOnly && code === 'KeyQ')) {
    e.preventDefault()
    if (current.value) lookupWord(current.value.english, current.value.type || 'word')
    return
  }
  // 朗读：Ctrl+P（Mac 为 Cmd+P）或 Alt+P，阻止浏览器打印对话框；带 key 触发主发音按钮波浪动画，焦点留在输入框
  if ((ctrl && key === 'p') || (altOnly && code === 'KeyP')) {
    e.preventDefault()
    if (current.value) speakKeepFocus(current.value.english, 0, null, 'main')
    return
  }
  // 重做：Ctrl+R — 答错后重做这一题（答错时阻止浏览器默认刷新并重做；未答错时放行）
  if (ctrl && key === 'r') {
    if (result.value === 'wrong') {
      e.preventDefault()
      redo()
    }
    return
  }
  // 重做：Alt+R — 只要本题已有作答或判定，就重置为可作答状态（不限答错）；全新题给提示，避免按了没反应
  if (altOnly && code === 'KeyR') {
    e.preventDefault()
    if (!current.value) return
    if (result.value || answer.value) {
      redo()
      showToast('已重置本题，可重新作答')
    } else {
      showToast('本题还没有作答，直接输入答案即可')
    }
    return
  }
  // 提交：Ctrl+Enter 或 Alt+Enter，等同于普通输入框的提交效果（提交当前答案）
  if ((ctrl && e.key === 'Enter') || (altOnly && e.key === 'Enter')) {
    e.preventDefault()
    submit()
    return
  }
  if (e.key !== 'Enter') return
  // 回车跳下一题：答错、重做答对、或答对且关闭了自动下一题（此时停留在本题，回车等价于点「下一题」）
  const canSkip = result.value === 'wrong' || (result.value === 'correct' && (isRedo.value || !settings.value.autoNext))
  if (!canSkip) return
  const tag = e.target && e.target.tagName
  if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA') return
  e.preventDefault()
  next()
}

// 跨零点自动刷新"今日"统计（本地日期维度）
todayInterval = setInterval(() => {
  refreshToday()
  todayTick.value += 1
}, 30000)

// 页面从后台恢复（iOS 冻结恢复不重载页面，onActivated 不会触发）：重新对齐后端记忆
let lastResumeSync = 0
function onPageVisible() {
  if (document.visibilityState !== 'visible') return
  if (practiceMode.value !== 'condgroup') return
  const now = Date.now()
  if (now - lastResumeSync < 3000) return
  lastResumeSync = now
  loadSelection().finally(loadCondGroups)
}
function onPageShow(e) {
  if (e && e.persisted) onPageVisible()
}

onMounted(() => {
  document.addEventListener('visibilitychange', onPageVisible)
  window.addEventListener('pageshow', onPageShow)
  document.addEventListener('keydown', onGlobalKeydown)
  setPendingFromQuery()
  if (pendingWord.value) next()
  // 先取后端记忆的当前分组，再加载列表：避免"自动选中第一组"把后端记忆覆盖掉
  loadSelection().finally(() => {
    selectionLoaded = true
    loadGroups()
    loadCondGroups()
    // 三次都失败（长时间后台后首包未恢复）：2 秒后再补取一次，成功后才允许兜底第一组
    if (!selectionKnown) setTimeout(() => loadSelection().finally(loadCondGroups), 2000)
    // 条件组加载失败重试：iOS 首包网络不稳/后台冻结恢复时首次 loadCondGroups 可能失败，
    // 若 words 已到位而组数据缺失，条件背会卡在"尚未设置条件分组"空状态不出题，多档延迟补拉
    setTimeout(loadCondGroups, 800)
    setTimeout(loadCondGroups, 2000)
    setTimeout(loadCondGroups, 5000)
  })
  window.addEventListener('vt:data-refreshed', onDataRefreshed)
})

onActivated(() => {
  // KeepAlive 切回：先对齐后端记忆，再静默刷新分组与今日统计（不打断当前题目，保留答题现场）
  loadSelection().finally(() => {
    loadGroups()
    loadCondGroups()
  })
  refreshToday()
  // 指定词跳转场景（词句库/详情弹框点背诵）：强制重设并出指定词，覆盖缓存残留/筛选状态/旧题占用等一切情况
  if (route.query.word || route.query.zh) {
    setPendingFromQuery()
    if (pendingWord.value) {
      next()
      return
    }
  }
  // 从词句库更正返回：若当前词句已被修改，同步最新内容并清空作答重新答
  if (current.value) {
    const fresh = words.value.find((w) => Number(w.id) === Number(current.value.id))
    if (fresh && (fresh.english !== current.value.english || fresh.chinese !== current.value.chinese || fresh.type !== current.value.type || fresh.pos !== current.value.pos)) {
      current.value = fresh
      answer.value = ''
      result.value = null
      revealed.value = false
      isRedo.value = false
    }
  }
  // 当前无题且出题池有词时自动出题（覆盖：空词库进入背诵页→去录入→切回的场景）
  if (!current.value && available.value.length) next()
})

watch(
  () => [route.query.word, route.query.zh],
  (v) => {
    // query 被清空（跳转已消费）时不动作，避免把刚跳到的题又换掉
    if (!v || (!v[0] && !v[1])) return
    setPendingFromQuery()
    next()
  }
)

// 词库异步加载完成兜底：词库加载完成后若路由带指定词（跳转背诵场景），
// 无论当前是否有题都强制重设并出指定词；否则仅当前无题时补出题（避免答题区空白）
watch(words, () => {
  if (route.query.word || route.query.zh) {
    setPendingFromQuery()
    if (pendingWord.value) {
      next()
      return
    }
  }
  if (!current.value && available.value.length) next()
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onPageVisible)
  window.removeEventListener('pageshow', onPageShow)
  document.removeEventListener('keydown', onGlobalKeydown)
  document.removeEventListener('click', closeWordBubble)
  window.removeEventListener('vt:data-refreshed', onDataRefreshed)
  clearAutoTimer()
  if (todayInterval) clearInterval(todayInterval)
})

// 首次进入时准备第一题并刷新今日统计
refreshToday()
next()
</script>

<template>
  <div class="practice">
    <!-- 今日统计 + 待练（两卡片一行，全局数据不受筛选影响，置顶显示） -->
    <div class="stats-row">
      <div class="stats-card">
        <div class="stats-title">今日背诵</div>
        <div class="today-grid">
          <button class="stat-item" @click="openRecords('correct')">
            <span class="stat-num ok">{{ todayStats.correct }}</span>
            <span class="stat-label">正确</span>
          </button>
          <button class="stat-item" @click="openRecords('wrong')">
            <span class="stat-num bad">{{ todayStats.wrong }}</span>
            <span class="stat-label">错误</span>
          </button>
          <div class="stat-item">
            <span class="stat-num">{{ todayUnique.totalWords }}</span>
            <span class="stat-label">已背词句</span>
          </div>
          <div class="stat-item">
            <span class="stat-num">{{ accuracy }}%</span>
            <span class="stat-label">正确率</span>
          </div>
        </div>
      </div>
      <button class="stats-card pending-card" @click="router.push('/library')">
        <div class="stats-title">总待练</div>
        <div class="pending-num">{{ pendingWords }}</div>
        <div class="pending-desc">未背熟词句</div>
      </button>
    </div>

    <!-- 背诵模式 + 题源（一个父卡：上半切模式，下半是当前模式的题源；功能与点击行为完全沿用原实现） -->
    <div class="mode-card">
      <div class="mode-row">
        <div class="mode-tabs">
          <button class="mode-tab" :class="{ active: practiceMode === 'random' }" @click="setMode('random')">随机背</button>
          <button class="mode-tab" :class="{ active: practiceMode === 'condgroup' }" @click="setMode('condgroup')">条件背</button>
          <button class="mode-tab" :class="{ active: practiceMode === 'group' }" @click="setMode('group')">分组背</button>
        </div>
        <button
          v-if="hasWords"
          class="filter-icon-btn"
          :class="{ active: hasFilter }"
          title="筛选"
          @touchstart.prevent="openFilterSheet"
          @mousedown.prevent
          @click="openFilterSheet"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>
        </button>
      </div>

      <!-- 简易分组模式：题源行 -->
      <div v-if="practiceMode === 'group'" class="group-row">
        <span class="src-bar"></span>
        <span class="src-label">题源</span>
        <button v-if="groups.length" class="group-select" @click="showGroupPicker = true">
          <span class="group-select-name">{{ selectedGroup?.name }}</span>
          <span class="group-select-progress">{{ selectedGroupStats?.size }} 条</span>
          <svg class="group-select-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <span v-else class="group-empty-hint">尚未设置分组</span>
        <button class="group-set-btn" title="分组设置" aria-label="分组设置" @click="openGroupModal">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
      </div>

      <!-- 条件分组模式：题源行 -->
      <div v-if="practiceMode === 'condgroup'" class="group-row">
        <span class="src-bar"></span>
        <span class="src-label">题源</span>
        <button v-if="condGroups.length" class="group-select" @click="openCondGroupPicker">
          <span class="group-select-name">{{ isMultiCond ? (selectedCondGroups[0]?.name + ' 等 ' + selectedCondGroups.length + ' 组') : selectedCondGroup?.name }}</span>
          <span class="group-select-progress">{{ isMultiCond ? selectedCondPoolCount + ' 条' : (selectedCondGroup ? condGroupPoolCount(selectedCondGroup) + ' 条' : '') }}</span>
          <svg class="group-select-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <span v-else class="group-empty-hint">尚未设置条件分组</span>
        <button class="group-set-btn" title="条件分组设置" aria-label="条件分组设置" @click="openCondGroupModal">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
      </div>
    </div>

    <!-- 当前筛选条件标签（微信风格，可单独删除；条件分组模式不回显条件） -->
    <div v-if="activeFilterChips.length && !isCondReadonly" class="filter-chips">
      <span v-for="chip in activeFilterChips" :key="chip.key" class="filter-chip">
        {{ chip.label }}
        <button v-if="!isCondReadonly" class="chip-del" title="移除该筛选" @click="removeFilterChip(chip.key)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </span>
      <span class="filter-total">共 {{ filteredTotal }} 条</span>
    </div>

    <!-- 空词库 -->
    <div v-if="!hasWords" class="empty-state">
      <div class="empty-icon">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#c8c8c8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
      </div>
      <p class="empty-title">词句库还是空的</p>
      <p class="empty-desc">先去录入一些词句，再来这里练习吧</p>
      <button class="empty-btn" @click="router.push('/input')">去录入单词</button>
    </div>

    <!-- 分组模式：尚未设置分组 -->
    <div v-else-if="groupEmpty" class="empty-state">
      <div class="empty-icon">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#c8c8c8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>
      </div>
      <p class="empty-title">{{ practiceMode === 'condgroup' ? '尚未设置条件分组' : '尚未设置分组' }}</p>
      <p class="empty-desc">{{ practiceMode === 'condgroup' ? '保存一组筛选条件作为题源，一组一组来背' : '点击上方「分组设置」把词句分成若干组，一组一组来背' }}</p>
      <button class="empty-btn" @click="practiceMode === 'condgroup' ? openCondGroupModal() : openGroupModal()">去设置分组</button>
    </div>

    <!-- 错题本模式：错题本为空 -->
    <div v-else-if="wrongState === 'empty'" class="empty-state">
      <div class="empty-icon">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#c8c8c8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
      </div>
      <p class="empty-title">错题本还是空的</p>
      <p class="empty-desc">在背单词中答错的单词会自动记入错题本</p>
      <button class="empty-btn" @click="setSource('all')">切换到全部词句库</button>
    </div>

    <!-- 错题本模式：错题本单词已全部背熟 -->
    <div v-else-if="wrongState === 'all-mastered'" class="empty-state">
      <div class="empty-icon">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#c8c8c8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
      </div>
      <p class="empty-title">错题本都背熟了</p>
      <p class="empty-desc">错题本里的单词都已达到背熟阈值</p>
      <button class="empty-btn" @click="setSource('all')">切换到全部词句库</button>
    </div>

    <!-- 全部背熟 / 所有分组都背完 -->
    <div v-else-if="allMastered && !filterEmpty" class="empty-state">
      <div class="empty-icon">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#c8c8c8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="7"/><polyline points="8.21 13.89 7 23 12 20 17 23 15.79 13.88"/></svg>
      </div>
      <p class="empty-title">{{ practiceMode === 'group' ? '所有分组都背完了' : practiceMode === 'condgroup' ? '该条件组都背完了' : '全部背熟了' }}</p>
      <p class="empty-desc">{{ practiceMode === 'group' ? '所选分组中的词句都已达到背熟阈值' : practiceMode === 'condgroup' ? '该条件组命中的未背熟词句都已背完' : '词句库中所有词句都已达到背熟阈值' }}</p>
      <button class="empty-btn" @click="router.push('/settings')">去设置调整</button>
    </div>

    <!-- 筛选下没有可练习词句 -->
    <div v-else-if="filterEmpty && !current" class="empty-state">
      <div class="empty-icon">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#c8c8c8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      </div>
      <p class="empty-title">「{{ filterSummary }}」下没有可练习的词句</p>
      <p class="empty-desc">{{ isCondReadonly ? '该条件组命中的词句都已背熟或不存在，可在分组设置里调整条件' : '试试切换类型筛选，或先录入一些' + filterSummary }}</p>
      <button v-if="!isCondReadonly" class="empty-btn" @click="clearTypeFilter">清除筛选</button>
    </div>

    <!-- 有可练习单词 -->
    <template v-else>

      <!-- 答题区（current 为空时不渲染，避免空指针崩溃） -->
      <div v-if="current" class="quiz-card">
        <button v-if="hasRemark" class="quiz-remark-btn" :class="{ 'is-open': showRemarkBubble }" title="查看备注" aria-label="查看备注" @click.stop="toggleRemarkBubble">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.2"/><path d="M12 7.4v5.8"/><circle cx="12" cy="16.5" r="1.25" fill="currentColor" stroke="none"/></svg>
        </button>
        <div v-if="hasRemark && showRemarkBubble" class="quiz-remark-bubble" @click.stop>
          <div class="quiz-remark-arrow"></div>
          <p class="quiz-remark-text">{{ current.remark }}</p>
        </div>
        <button class="quiz-lib-btn" title="在词句库中查看" aria-label="在词句库中查看" @click="openInLibrary">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/><path d="M8.5 12.6v-4.3l2 1.4 2-1.4v4.3"/></svg>
        </button>
        <button class="quiz-history-btn" title="答题历史" aria-label="答题历史" @click="openHistorySheet">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 8v4l3 2"/></svg>
        </button>
        <button class="quiz-eye-btn" :title="showChinese ? '隐藏中文释义' : '显示中文释义'" :aria-label="showChinese ? '隐藏中文释义' : '显示中文释义'" @click="toggleChinese">
          <svg v-if="showChinese" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
        </button>
        <button class="quiz-edit-btn" title="更正当前词句" @click="goEditCurrent">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
        </button>
        <p v-if="showChinese" class="quiz-label">中文</p>
        <p v-if="showChinese" class="quiz-word" :class="quizWordClass">{{ current.chinese }}</p>
        <p v-if="current.type && current.type !== 'word'" class="quiz-type">{{ current.type === 'phrase' ? '短语' : '句子' }}</p>
        <p v-if="current.pos" class="quiz-pos">{{ current.pos }}</p>

        <div class="quiz-sound">
          <button class="sound-btn" :class="{ 'is-playing': playingKey === 'main' }" @mousedown.prevent @click="speakKeepFocus(current.english, 0, null, 'main')"><span class="spk-static">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span>
            发音
          </button>
          <button class="sound-btn" @click="lookupWord(current.english, current.type || 'word')">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
            查询
          </button>
        </div>

        <div class="quiz-progress">
          <span class="progress-text">{{ current.count || 0 }}/{{ threshold }}</span>
          <div class="progress-bar">
            <div class="progress-fill" :style="{ width: Math.min(100, Math.round(((current.count || 0) / threshold) * 100)) + '%' }"></div>
          </div>
        </div>

        <div class="quiz-input">
          <!-- 单词/短语：单行输入框；句子：多行文本框 -->
          <input
            v-if="current.type !== 'sentence'"
            ref="answerInput"
            v-model="answer"
            type="text"
            lang="en"
            inputmode="text"
            enterkeyhint="go"
            autocorrect="off"
            placeholder="输入英文"
            :disabled="inputDisabled"
            @focus="focusEnabled = true; answerFocus = true"
            @blur="answerFocus = false"
            @keyup.enter="submit"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
          />
          <textarea
            v-else
            ref="answerInput"
            v-model="answer"
            lang="en"
            inputmode="text"
            rows="2"
            autocorrect="off"
            placeholder="输入英文"
            @input="autoGrowAnswer"
            :disabled="inputDisabled"
            @focus="focusEnabled = true; answerFocus = true"
            @blur="answerFocus = false"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
          ></textarea>
          <!-- 微信风格清空按钮：单行垂直居中，多行贴右上角 -->
          <button
            v-if="answer && answerFocus && !inputDisabled"
            class="quiz-clear"
            type="button"
            @mousedown.prevent
            @click="answer = ''"
            title="清空内容"
            aria-label="清空答案"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>

        <!-- 判定反馈（答对不显示任何提示块；答错仅显示错误信息，无重听按钮） -->
        <div v-if="result === 'wrong'" class="feedback wrong">
          <span class="fb-text">{{ revealed ? '已显示答案' : '回答错误' }}</span>
          <template v-if="current.type === 'word'">
            <strong class="correct-word">{{ current.english }}</strong>
          </template>
          <template v-else-if="useCompare">
            <div class="cmp-line">
              <span class="cmp-label">你写的</span>
              <span v-if="userLine.blank" class="cmp-empty">{{ revealed ? '（未作答）' : '（空）' }}</span>
              <span v-else class="correct-word diff" @click="onAnswerWordClick">
                <span
                  v-for="(it, i) in userLine.items"
                  :key="i"
                  :class="it.type === 'miss'
                    ? 'miss-word'
                    : (it.punct ? 'diff-punct ' + (it.ok ? 'diff-ok' : 'diff-bad') : 'word-link ' + (it.ok ? 'diff-ok' : 'diff-bad'))"
                  :data-word="it.stem || undefined"
                >{{ it.word }}</span>
              </span>
            </div>
            <div class="cmp-line">
              <span class="cmp-label">参考答案</span>
              <span class="ref-line">
                <span
                  v-for="(w, i) in refTokens"
                  :key="'r' + i"
                  :class="stemOf(w) ? 'ref-word' : 'ref-punct'"
                  :data-word="stemOf(w) || undefined"
                >{{ w }}</span>
              </span>
            </div>
            <div v-if="allMatched" class="cmp-note">逐词对比一致，本句由 AI 复核判定</div>
          </template>
          <template v-else>
            <span class="correct-word diff" @click="onAnswerWordClick">
              <span
                v-for="(w, i) in diffResult"
                :key="i"
                :class="w.punct ? 'diff-punct ' + (w.ok ? 'diff-ok' : 'diff-bad') : 'word-link ' + (w.ok ? 'diff-ok' : 'diff-bad')"
                :data-word="w.punct ? undefined : stemOf(w.word)"
              >{{ w.word }}</span>
            </span>
            <div v-if="allMatched" class="cmp-note">逐词对比一致，本句由 AI 复核判定</div>
          </template>
        </div>

        <div class="quiz-actions">
          <template v-if="!result">
            <button class="btn ghost" :disabled="answeredLock" @mousedown.prevent @click="skip">换一题</button>
            <button class="btn ghost" :disabled="answeredLock" @click="revealAnswer">显示答案</button>
            <button class="btn primary" :disabled="!answer.trim() || answeredLock" @mousedown.prevent @click="submit">提交</button>
          </template>
          <template v-else-if="result === 'correct'">
            <!-- 答对：作答控件置灰，仅"下一题"可点（不自动跳时停留当前题） -->
            <button class="btn ghost" disabled>换一题</button>
            <button class="btn ghost" disabled>显示答案</button>
            <button class="btn primary" :disabled="answeredLock" @mousedown.prevent @click="skip">下一题</button>
          </template>
          <template v-else>
            <button class="btn primary" :disabled="answeredLock" @click="redo">重做这一题</button>
            <button class="btn ghost" :disabled="answeredLock" @click="skip">下一题</button>
          </template>
        </div>
      </div>
      <div v-else class="quiz-loading">正在准备题目…</div>
    </template>

    <!-- 筛选底部面板：任意状态都可打开 -->
    <transition name="sheet">
      <div v-if="showFilterSheet" class="sheet-mask" @click.self="closeFilterSheet" @touchstart="onLayerTouchStart" @touchmove="onLayerMaskTouchmove">
        <div class="sheet">
          <div class="sheet-title">
            <span>筛选<span v-if="isCondReadonly" class="sheet-readonly-tip">（修改将保存到当前条件分组）</span></span>
            <button class="sheet-close" type="button" aria-label="关闭筛选" @mousedown.prevent @click="dismissFilterSheet">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>
          <div class="sheet-body">
            <div class="sheet-group">
              <div class="sheet-group-title">出题来源</div>
              <div class="sheet-opts">
                <button
                  v-for="opt in sourceOptions"
                  :key="opt.value"
                  class="sheet-opt"
                   :class="{ active: draftSourceMode === opt.value }"
                  @click="draftSourceMode = opt.value"
                >{{ opt.label }}</button>
              </div>
            </div>
            <div class="sheet-group">
              <div class="sheet-group-title">类型</div>
              <div class="sheet-opts">
                <button
                  v-for="opt in typeFilterOptions"
                  :key="opt.value"
                  class="sheet-opt"
                   :class="{ active: draftTypeFilter === opt.value }"
                  @click="draftTypeFilter = opt.value"
                >{{ opt.label }}</button>
              </div>
            </div>
            <div class="sheet-group">
              <div class="sheet-group-title">背熟次数</div>
              <div class="kw-input-wrap mastery-wrap">
                <input
                  v-model="draftMasteryLimit"
                  class="sheet-keyword-input mastery-input"
                  type="number"
                  inputmode="numeric"
                  min="0"
                  max="999"
                  :max="threshold"
                  placeholder="不填表示不限制，填 N 时只显示背熟 ≤N 次的词句"
                  @input="filterError = ''"
                  @focus="masteryFocus = true"
                  @blur="masteryFocus = false"
                  @keydown.enter="applyFilterSheet"
                />
                <button
                  v-if="draftMasteryLimit && masteryFocus"
                  class="kw-clear"
                  type="button"
                  @mousedown.prevent
                  @click="draftMasteryLimit = ''"
                  title="清空内容"
                  aria-label="清空背熟次数"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
              <p v-if="filterError" class="mastery-error">{{ filterError }}</p>
            </div>
            <div class="sheet-group">
              <div class="sheet-group-title">
                关键字
                <span class="kw-count">{{ draftKeywords.length }}/50</span>
              </div>
              <div v-for="(k, i) in draftKeywords" :key="'kw' + i" class="kw-row">
                <div class="kw-input-wrap">
                  <input
                    v-model="draftKeywords[i]"
                    class="sheet-keyword-input"
                    type="text"
                    placeholder="按备注 / 中文 / 英文过滤"
                    maxlength="50"
                    @focus="kwFocusIdx = i"
                    @blur="kwFocusIdx = -1"
                    @keydown.enter="applyFilterSheet"
                  />
                  <button
                    v-if="draftKeywords[i] && kwFocusIdx === i"
                    class="kw-clear"
                    type="button"
                    @mousedown.prevent
                    @click="draftKeywords[i] = ''"
                    title="清空内容"
                    aria-label="清空该关键字"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
                <button
                  v-if="draftKeywords.length > 1"
                  class="kw-del"
                  type="button"
                  @click="removeKeywordRow(i)"
                  title="删除该关键字"
                  aria-label="删除该关键字"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
                </button>
              </div>
              <button v-if="draftKeywords.length < 50" type="button" class="kw-add" @click="addKeywordRow">+ 添加关键字</button>
              <button
                type="button"
                class="kw-note-toggle"
                :class="{ on: draftRemarkFilter === 'none' }"
                @touchstart.prevent="onNoteTouchStart"
                @touchend="onNoteTouchEnd($event, () => (draftRemarkFilter = draftRemarkFilter === 'none' ? 'any' : 'none'))"
                @mousedown.prevent="draftRemarkFilter = draftRemarkFilter === 'none' ? 'any' : 'none'"
              >
                <span class="kw-note-box">
                  <svg v-if="draftRemarkFilter === 'none'" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                </span>
                <span>仅看备注为空</span>
              </button>
              <p v-if="draftRemarkFilter === 'none'" class="kw-note-tip">只显示没有备注的词句；关键字仍按中文/英文搜索</p>
            </div>
          </div>
          <div class="sheet-foot">
            <button class="sheet-btn ghost" @mousedown.prevent @click="resetFilterSheet">重置</button>
            <button
              v-if="practiceMode !== 'condgroup'"
              type="button"
              class="sheet-btn save"
              @touchstart.prevent="openSaveGroupDialog"
              @mousedown.prevent
              @click="openSaveGroupDialog"
            >存为条件组</button>
            <button class="sheet-btn primary" @touchstart.prevent="applyFilterSheet" @mousedown.prevent @click="applyFilterSheet">确定</button>
          </div>
        </div>
      </div>
    </transition>

    <!-- 当前题目的答题历史：公共组件，词句库复用同一弹层 -->
    <AnswerHistorySheet
      :show="showHistorySheet"
      :chinese="current?.chinese || ''"
      :english="current?.english || ''"
      @close="closeHistorySheet"
    />

    <div
      v-if="saveGroupDialog"
      class="wx-confirm-mask"
      @click.self="closeSaveGroupDialog"
      @touchstart.stop
      @touchmove.stop.prevent
    >
      <div class="wx-confirm wx-prompt">
        <div class="wx-prompt-title">保存为条件组</div>
        <div class="wx-prompt-body">
          <input
            v-model="saveGroupDialog.name"
            class="wx-prompt-input"
            type="text"
            placeholder="请输入条件组名称"
            maxlength="20"
            @input="saveGroupDialog.error = ''"
            @keydown.enter="submitSaveGroup"
          />
          <p v-if="saveGroupDialog.error" class="wx-prompt-error">{{ saveGroupDialog.error }}</p>
        </div>
        <div class="wx-confirm-actions">
          <button class="wx-confirm-btn" type="button" @click="closeSaveGroupDialog">取消</button>
          <button class="wx-confirm-btn primary" type="button" @touchstart.prevent="submitSaveGroup" @mousedown.prevent @click="submitSaveGroup">保存</button>
        </div>
      </div>
    </div>

    <!-- 轻提示 -->
    <transition name="fade">
      <div v-if="toastText" class="vt-toast">{{ toastText }}</div>
    </transition>

    <!-- 微信风格确认框 -->
    <div
      v-if="confirmDialog"
      class="wx-confirm-mask"
      @click.self="answerConfirm(false)"
      @touchstart.stop
      @touchmove.stop.prevent
    >
      <div class="wx-confirm">
        <div class="wx-confirm-text">{{ confirmDialog.text }}</div>
        <div class="wx-confirm-actions">
          <button class="wx-confirm-btn" type="button" @touchstart.prevent="answerConfirm(false)" @mousedown.prevent @click="answerConfirm(false)">取消</button>
          <button class="wx-confirm-btn primary" type="button" @touchstart.prevent="answerConfirm(true)" @mousedown.prevent @click="answerConfirm(true)">确定</button>
        </div>
      </div>
    </div>
  </div>

    <!-- 今日记录弹窗 -->
    <div v-if="showRecordsModal" class="modal-mask" @click.self="closeRecords" @touchstart="onLayerTouchStart" @touchmove="onLayerMaskTouchmove">
      <div class="modal">
        <div class="modal-head">
          <h3>今日背诵记录</h3>
          <button class="modal-close" @click="closeRecords">✕</button>
        </div>
        <div class="modal-tabs">
          <button class="tab-btn" :class="{ active: modalTab === 'all' }" @click="modalTab = 'all'">
            全部 ({{ todayStats.total }})
          </button>
          <button class="tab-btn" :class="{ active: modalTab === 'correct' }" @click="modalTab = 'correct'">
            正确 ({{ todayStats.correct }})
          </button>
          <button class="tab-btn" :class="{ active: modalTab === 'wrong' }" @click="modalTab = 'wrong'">
            错误 ({{ todayStats.wrong }})
          </button>
        </div>
        <div class="modal-body">
          <p v-if="!modalRecords.length" class="empty-tip">
            今天还没有{{ modalTab === 'all' ? '背诵记录' : (modalTab === 'correct' ? '答对' : '答错') + '的单词记录' }}
          </p>
          <ul v-else class="modal-list">
            <li v-for="(r, i) in modalRecords" :key="r.id" class="modal-item">
              <div class="m-main">
                <span class="m-en">{{ r.english }}</span>
                <span v-if="r.pos" class="m-pos">{{ r.pos }}</span>
                <button class="study-btn" @click="goPractice(r)" title="背诵">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>
                </button>
              </div>
              <div class="m-sub">
                <span class="m-zh">{{ r.chinese }}</span>
                <span v-if="!r.correct && r.userAnswer" class="m-wrong-answer">
                  你答：{{ r.userAnswer }}
                </span>
              </div>
            </li>
          </ul>
        </div>
      </div>
    </div>

    <!-- 词典查询弹窗 -->
    <div v-if="dictModal" class="dict-mask" @click.self="closeDict" @touchstart="onLayerTouchStart" @touchmove="onLayerMaskTouchmove">
      <div class="dict-modal">
        <div class="dict-head">
          <h3>{{ dictModal.word }}<button class="dict-copy" :class="{ copied: copyDone }" @click="copyDictTitle" :title="copyDone ? '已复制' : '复制标题'">
            <svg v-if="!copyDone" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          </button></h3>
          <button class="dict-close" @click="closeDict">✕</button>
        </div>
        <div class="dict-body">
          <AiUsageCard v-if="dictModal" :word="dictModal.word" :type="dictModal.type || 'word'" />
          <!-- 备注：短语/句子放在 AI 日常用法下方（有才显示） -->
          <div v-if="dictModal.data && dictModal.data.remark && dictModal.type !== 'word'" class="dict-meaning">
            <p class="dict-label">备注</p>
            <p class="remark-text">{{ dictModal.data.remark }}</p>
          </div>
          <div v-if="dictModal.type === 'phrase'" class="dict-speak-row">
            <button class="dict-speak-btn" :class="{ 'is-playing': playingKey === 'dict-main' }" @click="speak(dictModal.word, dictModal.type || 'word', null, 'dict-main')" title="朗读"><span class="spk-static">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span><span class="dict-speak-text">朗读</span>
            </button>
          </div>
          <div v-if="dictModal.loading" class="dict-loading">查询中…</div>
          <div v-else-if="dictModal.error" class="dict-error">{{ dictModal.error }}</div>
          <div v-else-if="dictModal.data">
            <div v-if="dictModal.data.translation" class="dict-meaning">
              <p class="dict-label">整句翻译</p>
              <div class="trans-block" @click="onDictTextClick">
                <div class="trans-src-row">
                  <p class="trans-src" v-html="wordify(dictModal.word, '')"></p>
                  <button class="speak-mini" :class="{ 'is-playing': playingKey === 'read' }" @click="speak(dictModal.word, dictModal.type || 'word', null, 'read')" title="朗读"><span class="spk-static">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span>
                  </button>
                </div>
                <p class="trans-dst">{{ dictModal.data.translation }}</p>
              </div>
            </div>
            <div v-if="dictModal.data.usphone || dictModal.data.ukphone" class="dict-phonetic">
              <span v-if="dictModal.data.ukphone" class="phonetic-item">
                英 [{{ dictModal.data.ukphone }}]
                <button class="speak-mini" :class="{ 'is-playing': playingKey === 'uk' }" @click="speakAccent(dictModal.word, 'uk', 'uk')" title="英式发音"><span class="spk-static">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span>
                </button>
              </span>
              <span v-if="dictModal.data.usphone" class="phonetic-item">
                美 [{{ dictModal.data.usphone }}]
                <button class="speak-mini" :class="{ 'is-playing': playingKey === 'us' }" @click="speakAccent(dictModal.word, 'us', 'us')" title="美式发音"><span class="spk-static">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span>
                </button>
              </span>
            </div>
            <div v-if="dictModal.data.examType && dictModal.data.examType.length" class="dict-exam">
              考试类型：{{ dictModal.data.examType.join(' / ') }}
            </div>
            <div v-if="dictModal.data.trs && dictModal.data.trs.length" class="dict-meaning">
              <p class="dict-label">释义</p>
              <ul>
                <li v-for="(tr, i) in dictModal.data.trs" :key="i">{{ tr }}</li>
              </ul>
            </div>
            <div v-if="dictModal.data.wfs && dictModal.data.wfs.length" class="dict-meaning" @click="onDictTextClick">
              <p class="dict-label">词形变化</p>
              <ul>
                <li v-for="(wf, i) in dictModal.data.wfs" :key="i" v-html="wordify(wf, '')"></li>
              </ul>
            </div>
            <div v-if="dictModal.data.phrases && dictModal.data.phrases.length" class="dict-meaning" @click="onDictTextClick">
              <p class="dict-label">相关短语</p>
              <ul class="sent-list">
                <li v-for="(s, i) in dictModal.data.phrases" :key="'ph' + i" class="sent-item">
                  <div class="sent-line">
                    <p class="sent-en" v-html="wordify(s.en, '')"></p>
                    <button class="sent-study" @click="goPractice(s.en)" title="背诵"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg></button>
                    <button class="sent-speak" :class="{ 'is-playing': playingKey === 'ph' + i }" @click="speakSentence(s.en, 'ph' + i)" title="朗读短语"><span class="spk-static">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span>
                    </button>
                  </div>
                  <p v-if="s.zh" class="sent-zh">{{ s.zh }}</p>
                </li>
              </ul>
            </div>
            <!-- 备注：单词放在例句上方（有才显示） -->
            <div v-if="dictModal.data.remark && dictModal.type === 'word'" class="dict-meaning">
              <p class="dict-label">备注</p>
              <p class="remark-text">{{ dictModal.data.remark }}</p>
            </div>
            <div v-if="dictModal.data.sentences && dictModal.data.sentences.length" class="dict-meaning" @click="onDictTextClick">
              <p class="dict-label">例句</p>
              <ul class="sent-list">
                <li v-for="(s, i) in dictModal.data.sentences" :key="i" class="sent-item">
                  <div class="sent-line">
                    <p class="sent-en" v-html="wordify(s.en, dictModal.word, s.aiHl)"></p>
                    <button v-if="s.manual" class="sent-study" @click="goPractice(s.en)" title="背诵"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg></button>
                    <button class="sent-speak" :class="{ 'is-playing': playingKey === 's' + i }" @click="speakSentence(s.en, 's' + i)" title="朗读例句"><span class="spk-static">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span>
                    </button>
                  </div>
                  <p v-if="s.zh" class="sent-zh">{{ s.zh }}</p>
                </li>
              </ul>
            </div>
          </div>
        </div>

      </div>
    </div>

        <!-- 单词气泡 -->
        <div v-if="wordBubble" ref="wbEl" class="wb-pop" :style="{ top: wordBubble.top + 'px', left: wordBubble.left + 'px', width: wordBubble.width + 'px', opacity: wordBubble.ready ? 1 : 0 }" @click.stop>
          <div class="wb-arrow" :class="{ flip: wordBubble.flip }" :style="{ left: wordBubble.arrowLeft + 'px' }"></div>
          <div v-if="wordBubble.loading" class="wb-loading">查询中…</div>
          <div v-else-if="wordBubble.error" class="wb-error">{{ wordBubble.error }}</div>
          <template v-else-if="wordBubble.data">
            <div class="wb-head">
              <span class="wb-word">{{ wordBubble.word }}</span>
              <button class="speak-mini" :class="{ 'is-playing': playingKey === 'bubble' }" @click="speak(wordBubble.word, 'word', null, 'bubble')" title="朗读"><span class="spk-static">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></span><span class="spk-eq"><i></i><i></i><i></i></span>
              </button>
            </div>
            <div v-if="wordBubble.data.usphone || wordBubble.data.ukphone" class="wb-phone">
              <span v-if="wordBubble.data.ukphone">英 [{{ wordBubble.data.ukphone }}]</span>
              <span v-if="wordBubble.data.usphone" style="margin-left:8px">美 [{{ wordBubble.data.usphone }}]</span>
            </div>
            <ul v-if="wordBubble.data.trs && wordBubble.data.trs.length" class="wb-trs">
              <li v-for="(tr, i) in wordBubble.data.trs.slice(0, 3)" :key="i">{{ tr }}</li>
            </ul>
            <div v-else-if="wordBubble.data.translation" class="wb-trans">{{ wordBubble.data.translation }}</div>
          </template>
        </div>

    <!-- 选择分组（微信风格底部弹层） -->
    <div v-if="showGroupPicker" class="picker-mask" @click.self="showGroupPicker = false" @touchstart="onLayerTouchStart" @touchmove="onLayerMaskTouchmove">
      <div class="picker-sheet">
        <div class="picker-head">选择分组</div>
        <div class="picker-list">
          <button v-for="g in groupStats" :key="g.id" class="picker-item" @click="pickGroup(g)">
            <span class="picker-name">{{ g.name }}</span>
            <span class="picker-progress">{{ g.size }} 条</span>
            <svg v-if="g.id === selectedGroupId" class="picker-check" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          </button>
        </div>
        <button class="picker-cancel" @click="showGroupPicker = false">取消</button>
      </div>
    </div>

    <!-- 分组设置弹框（简易分组） -->
    <div v-if="showGroupModal" class="modal-mask" @click.self="closeGroupModal" @touchstart="onLayerTouchStart" @touchmove="onLayerMaskTouchmove">
      <div class="modal group-modal">
        <div class="modal-head">
          <h3>分组设置</h3>
          <button class="modal-close" @click="closeGroupModal">✕</button>
        </div>
        <div class="group-modal-tip">
          <span :class="{ over: draftAssigned !== groupTotal }">已分配 {{ draftAssigned }} / 总词数 {{ groupTotal }}</span>
          <span v-if="draftAssigned !== groupTotal" class="group-tip-diff">还需 {{ groupTotal - draftAssigned }} 词才能保存</span>
          <span v-else-if="reshuffleFlash" class="group-tip-flash">· 已重新分配，组内内容已更新（数量不变）</span>
        </div>
        <div class="modal-body group-modal-body">
          <div v-if="!draftGroups.length" class="empty-tip">还没有分组，点击下方「添加一组」开始</div>
          <div
            v-for="(g, i) in draftGroups"
            :key="i"
            class="group-card"
            :class="{ 'is-drag-src': isDragSource('group', i) }"
            :style="dragItemStyle('group', i)"
            @touchstart="onDragStart($event, i, 'group')"
            @mousedown="onMouseDragStart($event, i, 'group')"
            @touchmove="onDragMove"
            @touchend="onDragEnd"
            @touchcancel="onDragEnd"
          >
            <div class="g-inputs">
              <div class="drag-handle" title="长按拖动排序">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="5" y1="7" x2="19" y2="7"/><line x1="5" y1="12" x2="19" y2="12"/><line x1="5" y1="17" x2="19" y2="17"/></svg>
              </div>
              <div class="g-cell g-cell-name">
                <span class="g-cell-label">名称</span>
                <input class="g-cell-input" type="text" v-model="g.name" placeholder="组名" />
              </div>
              <div class="g-cell">
                <span class="g-cell-label">数量</span>
                <input class="g-cell-input" type="number" min="0" v-model.number="g.size" />
              </div>
              <button class="g-del" title="删除该组" @click="removeGroupDraft(i)">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
          <button class="g-add" @click="addGroupDraft">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            添加一组
          </button>
          <button v-if="draftGroups.length" class="g-reshuffle" :disabled="reshuffling" @click="reshuffleGroups">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="4" x2="21" y2="21"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>
            {{ reshuffling ? '分配中…' : '重新分配' }}
          </button>
          <p v-if="groupError" class="group-error">{{ groupError }}</p>
        </div>
        <div class="group-modal-foot">
          <button class="btn ghost group-cancel" @click="closeGroupModal">取消</button>
          <button class="btn primary group-save" :disabled="!draftValid" @click="saveGroupsDraft">保存</button>
        </div>
      </div>
    </div>

    <!-- 选择条件分组（微信风格底部弹层） -->
    <div v-if="showCondGroupPicker" class="picker-mask" @click.self="showCondGroupPicker = false" @touchstart="onLayerTouchStart" @touchmove="onLayerMaskTouchmove">
      <div class="picker-sheet">
        <div class="picker-head">选择条件分组</div>
        <div class="picker-list">
          <button v-for="g in condGroups" :key="g.id" class="picker-item" @click="toggleCondPick(g)">
            <span class="picker-name">{{ g.name }}</span>
            <span class="picker-progress">{{ condGroupPoolCount(g) }} 条</span>
            <svg v-if="draftCondIds.some((id) => Number(id) === Number(g.id))" class="picker-check" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          </button>
        </div>
        <div class="picker-actions">
          <button class="picker-cancel" @click="cancelCondPick">取消</button>
          <button class="picker-confirm" @click="confirmCondPick">完成</button>
        </div>
      </div>
    </div>

    <!-- 条件分组设置弹框（列表视图 / 编辑视图） -->
    <div v-if="showCondGroupModal" class="modal-mask" @click.self="closeCondGroupModal" @touchstart="onLayerTouchStart" @touchmove="onLayerMaskTouchmove">
      <div class="modal cond-modal">
        <!-- 列表视图 -->
        <template v-if="!condEditing">
          <div class="modal-head">
            <h3>条件分组设置</h3>
            <button class="modal-close" @click="closeCondGroupModal">✕</button>
          </div>
          <div class="modal-body cond-modal-body">
            <div v-if="!condGroups.length" class="empty-tip">还没有条件分组，点击下方「新增条件分组」开始</div>
            <div
              v-for="(g, i) in condGroups"
              :key="g.id"
              class="cond-card"
              :class="{ 'is-drag-src': isDragSource('cond', i) }"
              :style="dragItemStyle('cond', i)"
              @touchstart="onDragStart($event, i, 'cond')"
              @mousedown="onMouseDragStart($event, i, 'cond')"
              @touchmove="onDragMove"
              @touchend="onDragEnd"
              @touchcancel="onDragEnd"
            >
              <div class="drag-handle" title="长按拖动排序">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="5" y1="7" x2="19" y2="7"/><line x1="5" y1="12" x2="19" y2="12"/><line x1="5" y1="17" x2="19" y2="17"/></svg>
              </div>
              <div class="cond-card-main">
                <div class="cond-card-title">
                  <span class="cond-name">{{ g.name }}</span>
                </div>
                <div class="cond-summary">{{ condSummary(g) }}</div>
              </div>
              <div class="cond-card-ops">
                <button class="cond-edit-btn" title="编辑" @click="startEditCondGroup(g)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                </button>
                <button class="cond-del-btn" title="删除" @click="deleteCondGroup(g)">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                </button>
              </div>
            </div>
            <p v-if="condGroupError" class="group-error">{{ condGroupError }}</p>
          </div>
          <div class="group-modal-foot">
            <button class="g-add" @click="startCreateCondGroup">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              新增条件分组
            </button>
          </div>
        </template>
        <!-- 编辑视图：序号 + 名称 + 条件选择器（与筛选功能一致） -->
        <template v-else>
          <div class="modal-head">
            <h3>{{ condEditing.id ? '编辑条件分组' : '新增条件分组' }}</h3>
            <button class="modal-close" @click="condEditing = null">✕</button>
          </div>
          <div class="modal-body cond-modal-body">
            <div class="ce-group ce-group-first">
              <div class="ce-group-title">名称</div>
              <div class="kw-input-wrap">
                <input
                  class="ce-input"
                  type="text"
                  v-model="condEditing.name"
                  placeholder="给这组条件起个名字"
                  maxlength="50"
                  @focus="nameFocus = true"
                  @blur="nameFocus = false"
                />
                <button
                  v-if="condEditing.name && nameFocus"
                  class="kw-clear"
                  type="button"
                  @mousedown.prevent
                  @click="condEditing.name = ''"
                  title="清空内容"
                  aria-label="清空名称"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
            </div>
            <div class="ce-group">
              <div class="ce-group-title">出题来源</div>
              <div class="sheet-opts">
                <button
                  v-for="opt in sourceOptions"
                  :key="opt.value"
                  class="sheet-opt"
                  :class="{ active: condEditing.sourceMode === opt.value }"
                  @click="condEditing.sourceMode = opt.value"
                >{{ opt.label }}</button>
              </div>
            </div>
            <div class="ce-group">
              <div class="ce-group-title">类型</div>
              <div class="sheet-opts">
                <button
                  v-for="opt in typeFilterOptions"
                  :key="opt.value"
                  class="sheet-opt"
                  :class="{ active: condEditing.typeFilter === opt.value }"
                  @click="condEditing.typeFilter = opt.value"
                >{{ opt.label }}</button>
              </div>
            </div>
            <div class="ce-group">
              <div class="ce-group-title">背熟次数</div>
              <div class="kw-input-wrap mastery-wrap">
                <input
                  class="ce-input mastery-input"
                  type="number"
                  inputmode="numeric"
                  min="0"
                  max="999"
                  placeholder="不填表示不限制，填 N 时只显示背熟 ≤N 次的词句"
                  :value="condEditing.masteryLimit ?? ''"
                  :max="threshold"
                  @focus="masteryFocus = true"
                  @blur="masteryFocus = false"
                  @input="onCondMasteryInput($event.target.value)"
                />
                <button
                  v-if="condEditing.masteryLimit !== null && condEditing.masteryLimit !== '' && masteryFocus"
                  class="kw-clear"
                  type="button"
                  @mousedown.prevent
                  @click="condEditing.masteryLimit = null"
                  title="清空内容"
                  aria-label="清空背熟次数"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
            </div>
            <div class="ce-group">
              <div class="ce-group-title">
                关键字
                <span class="kw-count">{{ condEditing.keywords.length }}/50</span>
              </div>
              <div v-for="(k, i) in condEditing.keywords" :key="'cekw' + i" class="kw-row">
                <div class="kw-input-wrap">
                  <input
                    v-model="condEditing.keywords[i]"
                    class="sheet-keyword-input"
                    type="text"
                    placeholder="按备注 / 中文 / 英文过滤"
                    maxlength="50"
                    @focus="kwFocusIdx = i"
                    @blur="kwFocusIdx = -1"
                  />
                  <button
                    v-if="condEditing.keywords[i] && kwFocusIdx === i"
                    class="kw-clear"
                    type="button"
                    @mousedown.prevent
                    @click="condEditing.keywords[i] = ''"
                    title="清空内容"
                    aria-label="清空该关键字"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
                <button
                  v-if="condEditing.keywords.length > 1"
                  class="kw-del"
                  type="button"
                  @click="removeCondKwRow(i)"
                  title="删除该关键字"
                  aria-label="删除该关键字"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
                </button>
              </div>
              <button v-if="condEditing.keywords.length < 50" type="button" class="kw-add" @click="addCondKwRow">+ 添加关键字</button>
              <button
                type="button"
                class="kw-note-toggle"
                :class="{ on: condEditing.remarkFilter === 'none' }"
                @touchstart.prevent="onNoteTouchStart"
                @touchend="onNoteTouchEnd($event, () => (condEditing.remarkFilter = condEditing.remarkFilter === 'none' ? 'any' : 'none'))"
                @mousedown.prevent="condEditing.remarkFilter = condEditing.remarkFilter === 'none' ? 'any' : 'none'"
              >
                <span class="kw-note-box">
                  <svg v-if="condEditing.remarkFilter === 'none'" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                </span>
                <span>仅看备注为空</span>
              </button>
              <p v-if="condEditing.remarkFilter === 'none'" class="kw-note-tip">只显示没有备注的词句；关键字仍按中文/英文搜索</p>
            </div>
            <p v-if="condGroupError" class="group-error">{{ condGroupError }}</p>
          </div>
          <div class="group-modal-foot">
            <button class="btn ghost group-cancel" @click="condEditing = null">取消</button>
            <button class="btn primary group-save" @touchstart.prevent="saveCondGroup" @mousedown.prevent @click="saveCondGroup">保存</button>
          </div>
        </template>
      </div>
    </div>
</template>

<style scoped>
.practice {
  padding: 8px 0 16px;
}

.empty-state {
  background: #fff;
  margin: 8px 16px;
  border-radius: 12px;
  padding: 48px 20px;
  text-align: center;
}
.empty-icon {
  display: flex;
  justify-content: center;
  margin-bottom: 16px;
}
.empty-title {
  font-size: 16px;
  color: var(--text-main);
  margin: 0 0 8px 0;
  font-weight: 500;
}
.empty-desc {
  font-size: 14px;
  color: var(--text-sub);
  margin: 0 0 24px 0;
}
.empty-btn {
  background: var(--primary);
  color: #fff;
  border: none;
  padding: 10px 32px;
  border-radius: 8px;
  font-size: 15px;
  cursor: pointer;
}

/* 背诵模式 + 题源：一个父卡（上半模式切换，下半题源行），用分隔线与绿竖条表达父子层级 */
.mode-card {
  margin: 0 16px 8px;
  background: #fff;
  border-radius: 12px;
  overflow: hidden;
}

.mode-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 8px 8px 8px;
}

/* 灰度轨道 + 白滑块选中：选中态不再用整块实心绿，主色只留给“下一题” */
.mode-tabs {
  display: flex;
  flex: 1;
  background: #f2f2f2;
  border-radius: 8px;
  padding: 2px;
  gap: 2px;
  min-width: 0;
}

.mode-tab {
  flex: 1;
  border: none;
  background: transparent;
  padding: 7px 0;
  font-size: 14px;
  color: #666;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.2s, color 0.2s;
}

.mode-tab.active {
  background: #fff;
  color: var(--primary);
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

/* 筛选图标：仍在模式行右侧、位置与行为不变；白底方块改为卡内浅底图标（次级操作感） */
.filter-icon-btn {
  flex-shrink: 0;
  width: 34px;
  height: 32px;
  touch-action: manipulation;
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  border-radius: 8px;
  color: var(--text-sub);
  cursor: pointer;
  transition: background 0.2s, color 0.2s;
}

.filter-icon-btn:active {
  background: #f5f5f5;
}

.filter-icon-btn.active {
  color: var(--primary);
  background: rgba(7, 193, 96, 0.1);
}

.filter-icon-btn:disabled {
  color: #c8c8c8;
  background: #f0f0f0;
  cursor: not-allowed;
}
.filter-icon-btn:disabled:active {
  background: #f0f0f0;
}

/* 筛选条件标签（微信风格：浅灰底小圆角 chip，可单独删除） */
.filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: -4px 16px 10px;
}

.filter-total {
  margin-left: auto;
  align-self: center;
  font-size: 12px;
  color: #b2b2b2;
  white-space: nowrap;
}

.filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  background: #f2f2f2;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  color: var(--text-sub);
}

.chip-del {
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  padding: 0;
  color: #b0b0b0;
  cursor: pointer;
}

.chip-del:active {
  color: #888;
}

/* 题源行：位于模式父卡下半部，靠 1px 分隔线 + 缩进 + 绿竖条 +「题源」标签表达“属于上面的模式” */
.group-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 46px;
  padding: 0 12px;
  border-top: 1px solid #f2f2f2;
}

.src-bar {
  flex: none;
  width: 3px;
  height: 18px;
  border-radius: 2px;
  background: var(--primary);
}

.src-label {
  flex: none;
  font-size: 12px;
  color: #999;
  margin-right: 2px;
}

/* 整行可点开原选择器：去掉白底块，只作为卡内的一行 */
.group-select {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  background: transparent;
  padding: 0;
  font-size: 14px;
  color: var(--text-main);
  appearance: none;
  -webkit-appearance: none;
  outline: none;
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  text-align: left;
}

.group-select-name {
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.group-select-progress {
  margin-left: auto;
  flex: none;
  font-size: 12px;
  color: #b2b2b2;
  white-space: nowrap;
}

.group-select-arrow {
  flex: none;
  color: #c0c0c0;
}

/* 选择分组：微信风格底部弹层 */
.picker-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  z-index: 700;
  display: flex;
  align-items: flex-end;
}

.picker-sheet {
  width: 100%;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  background: #ededed;
  border-radius: 12px 12px 0 0;
  overflow: hidden;
  padding-bottom: env(safe-area-inset-bottom);
  overscroll-behavior: contain;
  animation: pickerUp 0.2s ease-out;
}

@keyframes pickerUp {
  from {
    transform: translateY(100%);
  }
  to {
    transform: translateY(0);
  }
}

.picker-head {
  flex: none;
  background: #fff;
  text-align: center;
  padding: 13px 16px;
  font-size: 13px;
  color: #999;
}

.picker-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  background: #fff;
}

.picker-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 16px;
  border: none;
  background: #fff;
  border-bottom: 0.5px solid #f0f0f0;
  cursor: pointer;
  text-align: left;
}

.picker-item:last-child {
  border-bottom: none;
}

.picker-item:active {
  background: #f5f5f5;
}

.picker-name {
  font-size: 16px;
  color: var(--text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 50%;
}

.picker-progress {
  flex: 1;
  text-align: right;
  font-size: 13px;
  color: #999;
  white-space: nowrap;
}

.picker-check {
  color: var(--primary);
  flex: none;
}

.picker-cancel {
  flex: none;
  width: calc(100% - 16px);
  margin: 8px;
  padding: 13px;
  font-size: 16px;
  color: var(--text-main);
  background: #fff;
  border: none;
  border-radius: 12px;
  cursor: pointer;
}

.picker-cancel:active {
  background: #f5f5f5;
}

.picker-actions {
  flex: none;
  display: flex;
  gap: 8px;
  padding: 8px;
}

.picker-actions .picker-cancel {
  width: auto;
  flex: 1;
  margin: 0;
}

.picker-confirm {
  flex: 1;
  padding: 13px;
  font-size: 16px;
  color: var(--primary);
  background: #fff;
  border: none;
  border-radius: 12px;
  cursor: pointer;
}

.picker-confirm:active {
  background: #f5f5f5;
}

.group-empty-hint {
  flex: 1;
  min-width: 0;
  padding: 0;
  font-size: 14px;
  color: var(--text-sub);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 齿轮：行内次级入口，不再独立成白块 */
.group-set-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 46px;
  border: none;
  background: transparent;
  border-radius: 8px;
  color: #999;
  cursor: pointer;
  flex-shrink: 0;
}

.group-set-btn:active {
  background: #f5f5f5;
}

/* PC 端列表可拖动提示（触摸设备不显示） */
@media (hover: hover) and (pointer: fine) {
  .group-card,
  .cond-card {
    cursor: grab;
  }
  .group-card.is-drag-src,
  .cond-card.is-drag-src {
    cursor: grabbing;
  }
}

/* 分组设置弹框 */
.group-modal {
  max-width: 480px;
}

.group-modal-tip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 16px 0;
  font-size: 13px;
  color: var(--text-sub);
}

.group-modal-tip .over {
  color: var(--danger);
}

.group-tip-diff {
  color: var(--danger);
}

.group-modal-body {
  padding: 12px 16px 16px;
  background: #f7f7f7;
  border-radius: 0 0 12px 12px;
}

.group-card {
  background: #fff;
  border-radius: 12px;
  padding: 12px 12px 8px;
  margin-bottom: 14px;
  border: 0.5px solid #e5e5e5;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  position: relative;
  transition: transform 0.18s ease, box-shadow 0.18s ease;
  -webkit-user-select: none;
  user-select: none;
  -webkit-touch-callout: none;
}

/* 输入行：三个轻量字段 + 删除一行 */
.g-inputs {
  display: flex;
  align-items: center;
  gap: 10px;
}

.g-cell {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  background: #f5f5f5;
  border-radius: 8px;
  padding: 7px 10px;
}

.g-cell-name {
  flex: 1.6;
}

.g-cell-label {
  font-size: 12px;
  color: #999;
  flex: none;
}

.g-cell-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 14px;
  color: var(--text-main);
  padding: 0;
  text-align: left;
}

.g-del {
  border: none;
  background: none;
  padding: 6px;
  cursor: pointer;
  color: #999;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.g-del:active {
  color: #666;
}

.g-progress {
  margin-top: 8px;
  font-size: 13px;
  color: #999;
}

.g-add {
  width: 100%;
  border: none;
  background: #fff;
  border-radius: 10px;
  padding: 11px 12px;
  font-size: 14px;
  color: var(--primary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}

.g-add:active {
  background: #f5f5f5;
}

/* 重新分配（微信风格次要操作） */
.g-reshuffle {
  width: 100%;
  border: none;
  background: #fff;
  border-radius: 10px;
  padding: 11px 12px;
  margin-top: 10px;
  font-size: 14px;
  color: #576b95;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}

.g-reshuffle:active {
  background: #f5f5f5;
}

.g-reshuffle[disabled] {
  opacity: 0.6;
  cursor: default;
}

.group-tip-flash {
  font-size: 12px;
  color: var(--primary);
}

.group-error {
  color: var(--danger);
  font-size: 13px;
  margin-top: 8px;
}

.group-modal-foot {
  display: flex;
  gap: 8px;
  padding: 12px 16px 16px;
  background: #fff;
  border-top: 0.5px solid #f0f0f0;
  border-radius: 0 0 12px 12px;
}

.group-modal-foot .btn {
  flex: 1;
}

.group-modal-foot .g-add {
  flex: 1;
}

/* 条件分组设置弹框（微信风格，列表 + 编辑器） */
.cond-modal {
  max-height: 80vh;
  display: flex;
  flex-direction: column;
}
.cond-modal-body {
  overflow-y: auto;
  overscroll-behavior: contain;
}
.cond-card {
  display: flex;
  align-items: center;
  gap: 8px;
  background: #fff;
  border: 0.5px solid #ececec;
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 8px;
  position: relative;
  transition: transform 0.18s ease, box-shadow 0.18s ease;
  -webkit-user-select: none;
  user-select: none;
  -webkit-touch-callout: none;
}
/* 拖动把手（长按整卡可拖，把手只是提示） */
.drag-handle {
  flex: none;
  width: 18px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #c9c9c9;
  cursor: grab;
}
.drag-handle:active {
  color: #999;
}
.is-drag-src {
  border-color: #d9d9d9;
}
.cond-card-main {
  flex: 1;
  min-width: 0;
}
.cond-card-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 15px;
  color: var(--text-main);
}
.cond-seq {
  font-size: 12px;
  color: var(--primary);
  background: rgba(26, 173, 25, 0.1);
  border-radius: 4px;
  padding: 1px 5px;
  flex-shrink: 0;
}
.cond-name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cond-summary {
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-sub);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cond-card-ops {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}
.cond-edit-btn,
.cond-del-btn {
  width: 30px;
  height: 30px;
  border: none;
  background: #f2f2f2;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #576b95;
  cursor: pointer;
}
.cond-del-btn {
  color: #fa5151;
}
.cond-edit-btn:active,
.cond-del-btn:active {
  background: #e5e5e5;
}
/* 编辑器：序号 + 名称 + 条件选择 */
.ce-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.ce-label {
  width: 36px;
  font-size: 14px;
  color: var(--text-main);
  flex-shrink: 0;
}
.ce-input {
  flex: 1;
  height: 36px;
  border: 1px solid #e5e5e5;
  border-radius: 6px;
  background: #fff;
  font-size: 14px;
  padding: 0 12px;
  color: var(--text-main);
  outline: none;
  transition: border-color 0.2s;
}
.ce-input:focus {
  border-color: var(--primary);
  background: #fff;
}
.ce-input::placeholder {
  color: #b2b2b2;
}
.ce-seq {
  width: 70px;
  flex: none;
}
.ce-group {
  margin-top: 12px;
}
.ce-group-title {
  font-size: 13px;
  color: var(--text-sub);
  margin-bottom: 10px;
  font-weight: normal;
}
/* 弹框首项不需要额外上间距 */
.ce-group-first {
  margin-top: 0;
}
/* 筛选只读提示（条件分组模式） */
.sheet-readonly-tip {
  font-size: 12px;
  color: var(--text-sub);
  font-weight: 400;
}
.sheet-opt.readonly {
  opacity: 0.55;
}

/* 筛选底部面板（微信风格） */
.sheet-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  z-index: 200;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  touch-action: none;
}
.sheet {
  width: 100%;
  max-width: 480px;
  background: #f7f7f7;
  border-radius: 12px 12px 0 0;
  padding-bottom: env(safe-area-inset-bottom);
  overscroll-behavior: contain;
  touch-action: pan-y;
}
.sheet-title {
  position: relative;
  text-align: center;
  padding: 14px 44px;
  font-size: 16px;
  font-weight: 500;
  background: #fff;
  border-bottom: 1px solid #e5e5e5;
}
.sheet-close {
  position: absolute;
  right: 10px;
  top: 50%;
  transform: translateY(-50%);
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: #f2f2f2;
  color: #999;
  display: flex;
  align-items: center;
  justify-content: center;
  -webkit-tap-highlight-color: transparent;
}
.sheet-close:active {
  background: #e5e5e5;
}
.sheet-body {
  background: #fff;
  padding: 0 16px;
  max-height: 60vh;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
}
.sheet-group {
  padding: 14px 0;
}
.sheet-group-title {
  font-size: 13px;
  color: var(--text-sub);
  margin-bottom: 10px;
}
.sheet-opts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.sheet-opt {
  border: none;
  background: #f2f2f2;
  border-radius: 6px;
  padding: 7px 16px;
  font-size: 14px;
  color: var(--text-main);
  cursor: pointer;  transition: all 0.2s;
}
.sheet-opt.active {
  background: rgba(7, 193, 96, 0.1);
  color: var(--primary);
  font-weight: 500;
}
.sheet-keyword-input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid #e5e5e5;
  border-radius: 6px;
  padding: 8px 34px 8px 12px;
  font-size: 14px;
  color: var(--text-main);
  background: #fff;
  outline: none;
  transition: border-color 0.2s;
}
/* 背熟次数输入框：全宽、无右侧清空位；隐藏数字框上下箭头（微信风格） */
.mastery-wrap {
  width: 100%;
  flex: none;
}
.mastery-error {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.4;
  color: #fa5151;
}
/* wrap 内的条件弹框输入框保持占满整行 */
.kw-input-wrap > .ce-input {
  width: 100%;
  box-sizing: border-box;
}
.mastery-input {
  padding-right: 34px;
  width: 100%;
  box-sizing: border-box;
  -moz-appearance: textfield;
  appearance: textfield;
}
.mastery-input::-webkit-outer-spin-button,
.mastery-input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
.mastery-input::placeholder {
  color: #b0b0b0;
  font-size: 13px;
}
.sheet-keyword-input:focus {
  border-color: #e5e5e5;
}
.sheet-keyword-input::placeholder {
  color: #b2b2b2;
}
/* 多关键字组合搜索：微信风格输入行（输入框 + 清空× + 删除行 + 添加） */
.kw-count {
  color: #b2b2b2;
  font-size: 12px;
  font-weight: 400;
  margin-left: 4px;
}
.kw-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 10px;
}
.kw-input-wrap {
  position: relative;
  flex: 1;
}
.kw-clear {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  right: 8px;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: #b2b2b2;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 2;
}
.kw-clear:active {
  background: #8c8c8c;
}
.kw-del {
  flex-shrink: 0;
  margin-top: 2px;
  width: 30px;
  height: 30px;
  border: none;
  background: transparent;
  color: #b2b2b2;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.kw-del:active {
  background: #f2f2f2;
}
.kw-add {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: none;
  background: transparent;
  color: #576b95;
  font-size: 14px;
  padding: 6px 2px;
  cursor: pointer;
}
.kw-add:active {
  opacity: 0.7;
}
/* 关键字备注为空勾选（自定义方框，避免 iOS 原生 checkbox 样式不一致） */
.kw-note-toggle {
  display: flex;
  width: fit-content;
  align-items: center;
  gap: 7px;
  margin-top: 2px;
  padding: 6px 2px;
  border: none;
  background: transparent;
  color: var(--text-main);
  font-size: 13px;
  cursor: pointer;
}
.kw-note-toggle:active {
  opacity: 0.7;
}
.kw-note-box {
  width: 17px;
  height: 17px;
  border-radius: 4px;
  border: 1px solid #c9c9c9;
  background: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  flex: none;
  transition: background 0.12s ease, border-color 0.12s ease;
}
.kw-note-toggle.on .kw-note-box {
  border-color: var(--primary);
  background: var(--primary);
}
.kw-note-tip {
  margin: 0 0 2px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-sub);
}
.sheet-foot {
  display: flex;
  gap: 10px;
  padding: 12px 16px;
  background: #fff;
  border-top: 1px solid #f0f0f0;
}
.sheet-btn {
  flex: 1;
  border: none;
  border-radius: 8px;
  padding: 11px 0;
  font-size: 15px;
  cursor: pointer;
}
.sheet-btn.primary {
  background: var(--primary);
  color: #fff;
}
/* 保存为条件组：底部中间按钮（白底灰边，微信次级按钮） */
.sheet-btn.save {
  background: #fff;
  border: 1px solid #e5e5e5;
  color: #333333;
  font-size: 14px;
  padding: 10px 0;
  -webkit-tap-highlight-color: transparent;
}
.sheet-btn.save:active {
  background: #f2f2f2;
}

/* 名称输入弹框 */
.wx-prompt-title {
  padding: 22px 20px 0;
  text-align: center;
  font-size: 16px;
  font-weight: 500;
  color: #333;
}
.wx-prompt-body {
  padding: 14px 20px 20px;
}
.wx-prompt-input {
  width: 100%;
  box-sizing: border-box;
  height: 40px;
  padding: 0 12px;
  border: 1px solid #e5e5e5;
  border-radius: 8px;
  font-size: 15px;
  color: #333;
  outline: none;
  background: #fff;
}
.wx-prompt-input:focus {
  border-color: #e5e5e5;
}
.wx-prompt-error {
  margin: 8px 0 0;
  font-size: 13px;
  color: #e54b4b;
}

/* 轻提示 */
.vt-toast {
  position: fixed;
  left: 50%;
  bottom: 96px;
  transform: translateX(-50%);
  z-index: 3100;
  max-width: 72vw;
  padding: 10px 16px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.78);
  color: #fff;
  font-size: 14px;
  text-align: center;
}

/* 微信风格确认框 */
.wx-confirm-mask {
  position: fixed;
  inset: 0;
  z-index: 3000;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 44px;
}
.wx-confirm {
  width: 100%;
  max-width: 300px;
  background: #fff;
  border-radius: 12px;
  overflow: hidden;
  animation: wxConfirmPop 0.16s ease;
}
.wx-confirm-text {
  padding: 24px 20px;
  font-size: 15px;
  line-height: 1.65;
  color: #333;
  text-align: center;
  word-break: break-word;
}
.wx-confirm-actions {
  display: flex;
  border-top: 1px solid #eeeeee;
}
.wx-confirm-btn {
  flex: 1;
  height: 50px;
  border: none;
  background: #fff;
  font-size: 16px;
  color: #666;
  border-radius: 0;
  -webkit-tap-highlight-color: transparent;
}
.wx-confirm-btn + .wx-confirm-btn {
  border-left: 1px solid #eeeeee;
}
.wx-confirm-btn.primary {
  color: #07c160;
}
.wx-confirm-btn:active {
  background: #f2f2f2;
}
@keyframes wxConfirmPop {
  from { transform: scale(0.94); opacity: 0; }
  to { transform: scale(1); opacity: 1; }
}
.sheet-btn.ghost {
  background: #f2f2f2;
  color: var(--text-main);
}

.sheet-enter-active,
.sheet-leave-active {
  transition: transform 0.25s ease, opacity 0.25s;
}
.sheet-enter-from,
.sheet-leave-to {
  transform: translateY(100%);
}
.sheet-mask.sheet-enter-active,
.sheet-mask.sheet-leave-active {
  transition: opacity 0.25s;
}
.sheet-mask.sheet-enter-from,
.sheet-mask.sheet-leave-to {
  opacity: 0;
}

/* 今日统计 + 待练卡片（一行两组） */
.stats-row {
  display: flex;
  gap: 8px;
  margin: 0 16px 8px;
}

.stats-card {
  flex: 1;
  background: #fff;
  border-radius: 12px;
  padding: 12px 10px 10px;
  min-width: 0;
}

.stats-title {
  font-size: 12px;
  color: var(--text-sub);
  text-align: center;
  margin-bottom: 8px;
}

.today-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  row-gap: 8px;
}

.stat-item {
  text-align: center;
  border: none;
  background: transparent;
  cursor: pointer;
  padding: 0;
}

.stat-num {
  display: block;
  font-size: 19px;
  font-weight: 600;
  color: var(--text-main);
}

.stat-num.ok { color: var(--primary); }
.stat-num.bad { color: var(--danger); }

.stat-label {
  display: block;
  font-size: 11px;
  color: var(--text-sub);
  margin-top: 2px;
}

.pending-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border: none;
  width: 100%;
  font: inherit;
  cursor: pointer;
  text-align: center;
  -webkit-appearance: none;
  appearance: none;
}

.pending-num {
  font-size: 30px;
  font-weight: 700;
  color: var(--primary);
  text-align: center;
  line-height: 1.2;
}

.pending-desc {
  font-size: 11px;
  color: var(--text-sub);
  text-align: center;
  margin-top: 2px;
}

/* 答题卡片 */
.quiz-loading {
  padding: 40px 0;
  text-align: center;
  color: #999;
  font-size: 14px;
}
.quiz-card {
  position: relative;
  background: #fff;
  margin: 0 16px;
  border-radius: 12px;
  padding: 28px 20px;
  text-align: center;
}

.quiz-label {
  font-size: 13px;
  color: var(--text-sub);
  margin-bottom: 8px;
}

/* 备注：卡片左上角气泡图标，点击在原位下方弹出备注气泡（无备注时不显示） */
.quiz-remark-btn {
  position: absolute;
  top: 12px;
  left: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-sub);
  border-radius: 50%;
  cursor: pointer;
}

.quiz-remark-btn:active {
  background: rgba(0, 0, 0, 0.06);
}

.quiz-remark-btn.is-open {
  background: rgba(0, 0, 0, 0.06);
  color: var(--primary);
}

.quiz-remark-bubble {
  position: absolute;
  top: 42px;
  left: 12px;
  z-index: 30;
  max-width: calc(100% - 24px);
  padding: 10px 12px;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 10px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12);
  text-align: left;
}

.quiz-remark-arrow {
  position: absolute;
  top: -5px;
  left: 19px;
  width: 9px;
  height: 9px;
  background: #fff;
  border-left: 1px solid rgba(0, 0, 0, 0.08);
  border-top: 1px solid rgba(0, 0, 0, 0.08);
  transform: rotate(45deg);
}

.quiz-remark-text {
  margin: 0;
  max-height: 220px;
  overflow-y: auto;
  font-size: 13px;
  line-height: 1.65;
  color: #555;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 显示/隐藏中文释义：眼睛图标，位于右上角铅笔左侧 */
.quiz-eye-btn {
  position: absolute;
  top: 12px;
  right: 42px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-sub);
  border-radius: 50%;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.quiz-eye-btn:active {
  background: rgba(0, 0, 0, 0.06);
}

/* 答题历史：位于眼睛图标左侧 */
/* 词句库：历史按钮左侧，点开按当前英文在词句库筛选 */
.quiz-lib-btn {
  position: absolute;
  top: 12px;
  right: 102px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-sub);
  border-radius: 50%;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.quiz-lib-btn:active {
  background: rgba(0, 0, 0, 0.06);
}

.quiz-history-btn {
  position: absolute;
  top: 12px;
  right: 72px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-sub);
  border-radius: 50%;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.quiz-history-btn:active {
  background: rgba(0, 0, 0, 0.06);
}

/* 更正当前词句：铅笔图标绝对定位在卡片右上角（不占文档流，不影响"中文"居中） */
.quiz-edit-btn {
  position: absolute;
  top: 12px;
  right: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-sub);
  border-radius: 50%;
  cursor: pointer;
}
.quiz-edit-btn:active {
  background: rgba(0, 0, 0, 0.06);
}

/* 短语/句子类型小标签（与词句库列表一致，位于词性位置） */
.quiz-type {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 4px;
  background: rgba(7, 193, 96, 0.1);
  color: var(--primary);
  font-size: 12px;
  margin: 0 0 16px;
}

.quiz-word {
  font-size: 28px;
  font-weight: 700;
  color: var(--text-main);
  margin: 0 0 4px;
  word-break: break-word;
  overflow-wrap: anywhere;
  line-height: 1.35;
}
.quiz-word.long {
  font-size: 22px;
}
.quiz-word.xlong {
  font-size: 18px;
}

.quiz-pos {
  font-size: 14px;
  color: var(--text-sub);
  margin-bottom: 16px;
}

.quiz-sound {
  display: flex;
  justify-content: center;
  gap: 10px;
  margin-bottom: 16px;
}

.sound-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: #f5f5f5;
  color: var(--text-sub);
  font-size: 13px;
  padding: 7px 14px;
  border-radius: 6px;
  cursor: pointer;
}

.sound-btn:active { background: #e8e8e8; }

.quiz-progress {
  max-width: 300px;
  margin: 0 auto 16px;
}

.progress-text {
  display: block;
  font-size: 12px;
  color: var(--text-sub);
  margin-bottom: 4px;
}

.progress-bar {
  height: 4px;
  border-radius: 999px;
  background: #f0f0f0;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--primary);
  transition: width 0.3s ease;
}

.quiz-input {
  position: relative;
}

.quiz-input input,
.quiz-input textarea {
  width: 100%;
  padding: 12px 44px 12px 16px;
  font-size: 18px;
  text-align: center;
  border: 1px solid #e5e5e5;
  border-radius: 8px;
  outline: none;
  box-sizing: border-box;
}

.quiz-input textarea {
  resize: none;
  line-height: 1.5;
  font-family: inherit;
  min-height: 78px;
  overflow-y: hidden;
  transition: height 0.12s ease;
}

.quiz-input input:focus,
.quiz-input textarea:focus {
  border-color: var(--primary);
}

.quiz-input input:disabled,
.quiz-input textarea:disabled {
  background: #f5f5f5;
  color: var(--text-sub);
}

/* 微信风格清空按钮：单行输入框垂直居中 */
.quiz-clear {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  right: 10px;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: #b2b2b2;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 2;
}
.quiz-clear:active {
  background: #8c8c8c;
}
/* 多行文本框（句子答案）：清空按钮贴右上角，避免盖住文字 */
.quiz-input textarea ~ .quiz-clear {
  top: 8px;
  transform: none;
}

.feedback {
  margin: 16px 0 0;
  padding: 10px 14px;
  border-radius: 8px;
  font-size: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}

.feedback.correct {
  background: #e8f8ef;
  color: #07c160;
}

.feedback.wrong {
  background: #fdecec;
  color: #fa5151;
}

.fb-mastered {
  font-size: 12px;
  background: rgba(7,193,96,0.15);
  padding: 2px 8px;
  border-radius: 4px;
}

.correct-word {
  font-size: 18px;
  color: var(--danger);
}

/* 短语/句子逐词对比：答对词绿色，答错词红色，标点保持中性色 */
.correct-word.diff {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  color: #333;
}
.diff-ok {
  color: var(--success);
}
.diff-bad {
  color: var(--danger);
}
/* 标点与参考答案一致标绿、不一致标红；不加虚线下划线，也不可点查词 */
.correct-word.diff .diff-punct {
  cursor: default;
  padding: 0;
}

/* 答错双行对照：「你写的」行承担全部着色，参考答案行纯黑只读 */
.feedback.wrong .cmp-line {
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: flex-start;
  gap: 8px;
}
.cmp-label {
  flex: 0 0 auto;
  font-size: 12px;
  line-height: 26px;
  color: #9a9a9a;
  letter-spacing: 0.5px;
}
.cmp-empty {
  font-size: 15px;
  line-height: 26px;
  color: #9a9a9a;
}
/* 漏写的词：红色虚线占位框，显示参考答案里的原词，可点查词 */
.miss-word {
  color: var(--danger);
  border: 1px dashed rgba(250, 81, 81, 0.7);
  border-radius: 4px;
  padding: 0 4px;
  background: rgba(250, 81, 81, 0.05);
  font-size: 15px;
  line-height: 1.5;
  align-self: center;
}
.ref-line {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  font-size: 18px;
  color: #000;
}
.ref-word,
.ref-punct {
  color: #000;
}
.ref-word {
  cursor: pointer;
  padding: 0 1px;
  border-bottom: 1px dashed rgba(0, 0, 0, 0.12);
}
.cmp-note {
  width: 100%;
  font-size: 12px;
  line-height: 18px;
  color: #9a9a9a;
}

.speak-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: none;
  background: rgba(0,0,0,0.05);
  color: inherit;
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 4px;
  cursor: pointer;
}

.quiz-actions {
  display: flex;
  justify-content: center;
  gap: 10px;
  margin-top: 18px;
}

.quiz-actions .btn {
  flex: 1;
  max-width: 140px;
}

/* ===== 记录弹窗 ===== */
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0,0,0,0.5);
  display: flex;
  align-items: flex-end;
  justify-content: center;
  z-index: 100;
  touch-action: none;
}

.modal {
  background: #fff;
  border-radius: 16px 16px 0 0;
  width: 100%;
  max-width: 100%;
  max-height: 85vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  touch-action: pan-y;
}

.modal-head {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  position: relative;
  border-bottom: 0.5px solid #f0f0f0;
}

.modal-head h3 {
  font-size: 18px;
  margin: 0;
  color: var(--text-main);
  font-weight: 600;
}

.modal-close {
  position: absolute;
  right: 12px;
  top: 50%;
  transform: translateY(-50%);
  border: none;
  background: #f0f0f0;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  font-size: 14px;
  cursor: pointer;
  color: #888;
  display: flex;
  align-items: center;
  justify-content: center;
}

.modal-tabs {
  display: flex;
  padding: 12px 16px 0;
  gap: 8px;
}

.tab-btn {
  flex: 1;
  padding: 8px;
  border: none;
  background: #f5f5f5;
  border-radius: 8px;
  font-size: 14px;
  color: var(--text-sub);
  cursor: pointer;
}

.tab-btn.active {
  background: var(--primary);
  color: #fff;
}

.modal-body {
  padding: 12px 16px 16px;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
}

.empty-tip {
  text-align: center;
  padding: 40px 0;
  color: var(--text-sub);
  font-size: 15px;
}

.modal-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.modal-item {
  padding: 12px 0;
  border-bottom: 0.5px solid #f0f0f0;
}

.modal-item:last-child { border-bottom: none; }

.m-main {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

/* "背诵"按钮（跳转背诵该词） */
.study-btn {
  border: none;
  background: #f5f5f5;
  border-radius: 50%;
  width: 28px;
  height: 28px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #888;
  padding: 0;
  flex-shrink: 0;
  margin-left: auto;
}

.m-en { font-size: 16px; font-weight: 600; color: var(--text-main); }
.m-pos { font-size: 12px; color: var(--text-sub); background: #f5f5f5; padding: 2px 8px; border-radius: 4px; }
.m-sub { display: flex; flex-direction: column; gap: 2px; }
.m-zh { color: var(--text-sub); font-size: 14px; }
.m-wrong-answer { color: var(--danger); font-size: 13px; }

/* ===== 词典查询弹窗 ===== */
.dict-mask {
  position: fixed;
  inset: 0;
  background: rgba(0,0,0,0.5);
  display: flex;
  align-items: flex-end;
  justify-content: center;
  z-index: 100;
  touch-action: none;
}

.dict-modal {
  background: #fff;
  border-radius: 16px 16px 0 0;
  width: 100%;
  max-width: 100%;
  max-height: 85vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  touch-action: pan-y;
}

.dict-head {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  position: relative;
  border-bottom: 0.5px solid #f0f0f0;
}

.dict-head h3 {
  font-size: 18px;
  margin: 0;
  color: var(--text-main);
  font-weight: 600;
  max-width: 100%;
  padding: 0 40px 0 0;
  word-break: break-word;
  line-height: 1.4;
  text-align: left;
}

.dict-copy {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  vertical-align: -3px;
  margin-left: 2px;
  padding: 2px;
  border: none;
  background: none;
  color: #888;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.dict-copy.copied {
  color: #07c160;
}

.dict-close {
  position: absolute;
  right: 12px;
  top: 14px;
  transform: none;
  border: none;
  background: #f0f0f0;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  font-size: 14px;
  cursor: pointer;
  color: #888;
  display: flex;
  align-items: center;
  justify-content: center;
}

.dict-body {
  padding: 16px;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
}

/* 详情弹框：短语独立发音行（微信风格胶囊按钮），左右对齐内容区，下留白避免挤压释义 */
.dict-speak-row {
  padding: 12px 0;
}
.dict-speak-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: #f2f2f2;
  border: none;
  border-radius: 16px;
  padding: 6px 14px;
  color: #576b95;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.dict-speak-text {
  color: #576b95;
  font-size: 13px;
}
.dict-loading, .dict-error {
  text-align: center;
  padding: 40px 0;
  color: var(--text-sub);
  font-size: 15px;
}

.dict-error {
  color: var(--danger);
}

.dict-phonetic {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 16px;
  row-gap: 6px;
  margin-bottom: 16px;
  font-size: 15px;
  color: var(--text-sub);
}

.phonetic-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.speak-mini {
  border: none;
  background: #f5f5f5;
  border-radius: 50%;
  width: 28px;
  height: 28px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-sub);
  padding: 0;
}

.dict-exam {
  background: #f5f5f5;
  color: var(--text-sub);
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 13px;
  margin-bottom: 16px;
}

.dict-label {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-main);
  margin: 0 0 8px 0;
}

.dict-meaning {
  margin-bottom: 16px;
}

.remark-text {
  background: #f7f7f7;
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 14px;
  line-height: 1.6;
  color: #333;
  word-break: break-all;
  white-space: pre-wrap;
}

.trans-block {
  background: #f7f7f7;
  border-radius: 8px;
  padding: 10px 12px;
}

.trans-src-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.trans-src {
  font-size: 15px;
  color: var(--text-main);
  margin: 0;
  line-height: 1.5;
  word-break: break-word;
}

.trans-dst {
  font-size: 14px;
  color: var(--text-sub);
  margin: 0;
  line-height: 1.5;
}

.dict-meaning ul {
  padding: 0;
  margin: 0;
  list-style: none;
}

.dict-meaning li {
  padding: 8px 0;
  font-size: 15px;
  color: var(--text-main);
  border-bottom: 0.5px solid #f5f5f5;
  line-height: 1.5;
}

.dict-meaning li:last-child {
  border-bottom: none;
}

.sent-item {
  padding: 10px 0;
}
.sent-line {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.sent-en {
  flex: 1;
  font-size: 15px;
  color: var(--text-main);
  line-height: 1.6;
  margin: 0;
  word-break: break-word;
}
.sent-zh {
  font-size: 13px;
  color: var(--text-sub);
  line-height: 1.5;
  margin: 4px 0 0 0;
  word-break: break-word;
}
.sent-en :deep(.sent-hl) {
  color: var(--primary);
  font-weight: 600;
  background: rgba(7, 193, 96, 0.12);
  border-radius: 3px;
  padding: 0 2px;
}
.dict-meaning :deep(.word-link) {
  color: #576b95;
  cursor: pointer;
}
.correct-word.diff .word-link {
  cursor: pointer;
  border-bottom: 1px dashed rgba(87, 107, 149, 0.55);
  padding: 0 1px;
}
.correct-word.diff .word-link.diff-ok {
  border-bottom-color: rgba(7, 193, 96, 0.45);
}
.correct-word.diff .word-link.diff-bad {
  border-bottom-color: rgba(250, 81, 81, 0.45);
}
.dict-meaning :deep(.word-link.sent-hl) {
  color: var(--primary);
  font-weight: 600;
  background: rgba(7, 193, 96, 0.12);
  border-radius: 3px;
  padding: 0 2px;
}

/* 单词气泡（微信风格） */
.wb-pop {
  position: fixed;
  z-index: 600;
  max-width: 88vw;
  transition: opacity 0.15s;
  background: #fff;
  border-radius: 12px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
  padding: 12px 14px;
  box-sizing: border-box;
}
.wb-arrow {
  position: absolute;
  bottom: -6px;
  left: 50%;
  width: 0;
  height: 0;
  border: 6px solid transparent;
  border-bottom: 0;
  border-top: 6px solid #fff;
}
.wb-arrow.flip {
  bottom: auto;
  top: -6px;
  border-top: 0;
  border-bottom: 6px solid #fff;
}
.wb-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.wb-word {
  font-size: 17px;
  font-weight: 600;
  color: var(--text-main);
  word-break: break-word;
}
.wb-phone {
  font-size: 13px;
  color: var(--text-sub);
  margin-top: 4px;
}
.wb-trs {
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
  font-size: 14px;
  color: var(--text-main);
  line-height: 1.6;
}
.wb-trs li + li {
  margin-top: 2px;
}
.wb-trans {
  margin-top: 6px;
  font-size: 14px;
  color: var(--text-sub);
  line-height: 1.5;
}
.wb-loading,
.wb-error {
  font-size: 14px;
  color: var(--text-sub);
}
.sent-speak {
  flex-shrink: 0;
  border: none;
  background: none;
  padding: 2px;
  color: var(--text-sub);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
/* 详情弹框：例句/短语行内背诵按钮（微信风格绿色圆环图标，与列表页背诵按钮一致） */
.sent-study {
  flex-shrink: 0;
  border: none;
  background: none;
  padding: 2px;
  color: var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.sent-study:active {
  opacity: 0.7;
}
</style>
