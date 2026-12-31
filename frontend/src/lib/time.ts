// 时刻 → 「HH:mm」，固定 24 小时制，时区跟随浏览器；不是当天时带上月日。
//
// 口径对齐 ccweb 的 `labels.clockTime`（四条都是刻意的，别改）：
//   - `hour12: false` 不能省：英文 locale 默认 12 小时制会得到「02:23 PM」，
//     与中文界面的「14:23」两种写法并存；也**不要写 `hourCycle: "h24"`**
//     （它把午夜渲染成 `24:05`，而 `hour12: false` 是 `00:05`）。
//   - 不传 `timeZone`：不传就是浏览器所在时区，后端给的是 unix 毫秒。
//   - 只要时分不够：历史对话里隔夜甚至隔年的消息只写「14:23」读起来像今天发的，
//     所以当天之外补月日，不是当年再补年份；当天不补（多一段日期只是噪音）。
//
// `now` 只为测试可注入，正常调用不要传。
export function clockTime(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const at = new Date(ts);
  const time = at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const ref = new Date(now);
  const sameDay =
    Number.isFinite(now) &&
    at.getFullYear() === ref.getFullYear() &&
    at.getMonth() === ref.getMonth() &&
    at.getDate() === ref.getDate();
  if (sameDay) return time;
  const sameYear = Number.isFinite(now) && at.getFullYear() === ref.getFullYear();
  const day = at.toLocaleDateString(
    "zh-CN",
    sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" },
  );
  return `${day} ${time}`;
}
