/** 当日报告追加的幂等判断（2026-12-29，PR #10）。 */

/** 一轮报告在文件里的完整块（前后分隔符都算上）。 */
export function 报告块(output) {
  return '\n\n---\n\n' + String(output ?? '') + '\n'
}

/**
 * 这份旧报告里是否已经有**一模一样**的这一块。
 * 只认完整块，不用 `includes(output.trim())` —— 否则上一轮的长报告里正好含一句短话，
 * 下一轮真写出同一句短话也会被误判成重复而吞掉。
 */
export function 报告已写过(旧文, output) {
  if (typeof 旧文 !== 'string' || !旧文) return false
  return 旧文.includes(报告块(output))
}
