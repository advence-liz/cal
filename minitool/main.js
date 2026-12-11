import './compat.js';
import { renderMonth, describeDay, describeDayText } from '../calendar.js';
import { addWorkdays, countWorkdays, formatDate, parseDate } from '../workday.js';
import { coveredDays, suggestHolidayOpportunities } from '../bridge-plan.js';

const $ = id => document.getElementById(id);
const store = new Map(Object.entries(MOYU_HOLIDAYS).map(([year, days]) => [Number(year), new Map(days.map(day => [day.date, day]))]));
const years = [...store.keys()].sort((a, b) => a - b);
let today = formatDate(new Date());
let selected = today;
let month = today.slice(0, 7);
let leaveDates = new Set();

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || formatDate(parseDate(value, true), true) !== value) throw new Error('请填写有效日期');
  if (value < '1901-01-01' || value > '2099-12-31') throw new Error('日期须在 1901 年至 2099 年之间');
  return value;
}

function coverageWarning(start, end = start) {
  const missing = [];
  for (let year = Number(start.slice(0, 4)); year <= Number(end.slice(0, 4)); year++) if (!store.has(year)) missing.push(year);
  return missing.length ? `（${missing.join('、')} 年缺少假期数据，仅按周末估算）` : '';
}

function dayCount(start, end) {
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000) + 1;
}

function paragraph(text, parent) {
  const element = document.createElement('p');
  element.textContent = text;
  parent.appendChild(element);
}

function render() {
  const [year, number] = month.split('-').map(Number);
  $('month').value = month;
  renderMonth(year, number, $('calendar'), store, today, selected, '', leaveDates, { utc: true });
  $('previous').disabled = month <= '1901-01';
  $('next').disabled = month >= '2099-12';
  $('month-warning').textContent = coverageWarning(`${month}-01`);
  const detail = $('day-detail');
  detail.textContent = '';
  const heading = document.createElement('strong');
  heading.textContent = `${selected}  星期${'日一二三四五六'[parseDate(selected, true).getUTCDay()]}`;
  detail.appendChild(heading);
  for (const line of describeDayText(describeDay(selected, store, { utc: true }))) paragraph(line, detail);
}

function chooseDate(date) {
  selected = date;
  month = date.slice(0, 7);
  render();
}

function moveMonth(direction) {
  const [year, number] = month.split('-').map(Number);
  chooseDate(formatDate(new Date(Date.UTC(year, number - 1 + direction, 1)), true));
}

function refreshToday() {
  const next = formatDate(new Date());
  if (next === today) return;
  const followToday = selected === today;
  today = next;
  leaveDates.clear();
  $('plan-status').textContent = '';
  $('clear-plan').hidden = true;
  if (followToday) { selected = today; month = today.slice(0, 7); }
  render();
  renderPlans();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshToday();
});
$('previous').addEventListener('click', () => moveMonth(-1));
$('next').addEventListener('click', () => moveMonth(1));
$('today').addEventListener('click', () => { refreshToday(); chooseDate(today); });
$('month').addEventListener('change', () => {
  try { chooseDate(validDate(`${$('month').value}-01`)); }
  catch { $('month').value = month; }
});
function selectCell(event) {
  if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
  const cell = event.target.closest('.day');
  if (!cell) return;
  event.preventDefault();
  const date = cell.dataset.date;
  if (date < '1901-01-01' || date > '2099-12-31') return;
  chooseDate(date);
  const focus = $('calendar').querySelector(`[data-date="${date}"]`);
  if (focus) focus.focus({ preventScroll: true });
}
$('calendar').addEventListener('click', selectCell);
$('calendar').addEventListener('keydown', selectCell);
$('theme').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'light' : 'dark';
  $('theme').textContent = dark ? '深色' : '浅色';
  $('theme').setAttribute('aria-label', dark ? '切换深色模式' : '切换浅色模式');
});

$('range-form').addEventListener('submit', event => {
  event.preventDefault();
  try {
    const start = validDate($('start').value), end = validDate($('end').value);
    if (start > end) throw new Error('起始日期不能晚于结束日期');
    const days = dayCount(start, end);
    if (days > 3660) throw new Error('每次最多计算 3660 天，请缩小区间');
    $('range-result').textContent = `区间 ${days} 天，其中 ${countWorkdays(start, end, store)} 个工作日${coverageWarning(start, end)}`;
  } catch (error) { $('range-result').textContent = error.message; }
});
$('shift-form').addEventListener('submit', event => {
  event.preventDefault();
  try {
    const start = validDate($('shift-start').value);
    const raw = $('offset').value, offset = Number(raw);
    if (!raw.trim() || !Number.isInteger(offset) || Math.abs(offset) > 2600) throw new Error('工作日数须为 -2600 至 2600 的整数');
    const end = validDate(addWorkdays(start, offset, store));
    const [first, last] = [start, end].sort();
    $('shift-result').textContent = `${end}${coverageWarning(first, last)}`;
  } catch (error) { $('shift-result').textContent = error.message; }
});

function renderPlans() {
  const container = $('plans');
  container.textContent = '';
  const horizon = coveredDays(today, 400, store);
  const plans = horizon ? suggestHolidayOpportunities(store, { fromDate: today, horizonDays: horizon, maxLeaveDays: Number($('leave-budget').value) }) : [];
  for (const plan of plans.slice(0, 4)) {
    const article = document.createElement('article');
    article.className = 'plan';
    const heading = document.createElement('h3');
    heading.textContent = plan.naturalNames.join('、');
    article.appendChild(heading);
    const recommendation = plan.recommended;
    if (recommendation) {
      paragraph(`${recommendation.start} 至 ${recommendation.end} · 请 ${recommendation.cost} 天，休 ${recommendation.totalDays} 天`, article);
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '标到月历';
      button.addEventListener('click', () => {
        leaveDates = new Set(recommendation.leaveDates);
        chooseDate(recommendation.leaveDates[0]);
        $('plan-status').textContent = `已标注：请 ${recommendation.cost} 天，休 ${recommendation.totalDays} 天。请假日期：${recommendation.leaveDates.join('、')}`;
        $('clear-plan').hidden = false;
        $('month').focus({ preventScroll: true });
        $('calendar').scrollIntoView({ block: 'start' });
      });
      article.appendChild(button);
    } else paragraph(`${plan.naturalStart} 至 ${plan.naturalEnd}，自然休息 ${plan.naturalDays} 天；当前额度内没有更合适的拼假方案。`, article);
    container.appendChild(article);
  }
  if (!plans.length) paragraph('当前已收录日期内暂无可推荐的拼假方案。', container);
  if (horizon < 400) paragraph('假期数据不足的后续年份不生成拼假建议。', container);
}
$('leave-budget').addEventListener('change', () => {
  leaveDates.clear();
  $('plan-status').textContent = '';
  $('clear-plan').hidden = true;
  render();
  renderPlans();
});
$('clear-plan').addEventListener('click', () => {
  leaveDates.clear();
  $('plan-status').textContent = '已清除月历标注';
  $('clear-plan').hidden = true;
  render();
});

async function updateSafeArea() {
  const api = window.xhs && window.xhs.miniTool;
  if (!api || typeof api.getWindowInfo !== 'function') return;
  try {
    const info = await api.getWindowInfo();
    const buttons = info.menuButtons || {};
    const visible = rectangle => rectangle && rectangle.width > 0 && rectangle.height > 0;
    const rectangles = visible(buttons.capsule) ? [buttons.capsule] : [buttons.back, buttons.me, buttons.share].filter(visible);
    const top = rectangles.reduce((value, rectangle) => Math.max(value, rectangle.bottom), info.safeArea.top);
    document.documentElement.style.setProperty('--content-top', `${Math.max(16, top + 8)}px`);
  } catch { /* The calendar also runs without a native container. */ }
}
window.addEventListener('resize', updateSafeArea);
$('start').value = today;
$('end').value = formatDate(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0));
$('shift-start').value = today;
$('coverage').textContent = `中国大陆假期快照：${years.join('、')} 年。农历与节气在本机计算。`;
render();
renderPlans();
updateSafeArea();
document.documentElement.dataset.ready = 'true';
