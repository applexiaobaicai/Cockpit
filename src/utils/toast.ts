// 错误文案与失败 toast 的统一收口（M52）。
// errText 与旧写法 `e?.message || e` 完全等价（e 为假值时不加兜底文案），避免 toast 文案发生变化。
export const errText = (e: any) => String((e && e.message) || e);

export const failToast = (toast: ((m: string, err?: boolean) => void) | undefined, prefix: string, e: any) =>
  toast?.(`${prefix}失败：${errText(e)}`, true);
