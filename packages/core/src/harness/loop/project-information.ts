export const PROJECT_INFORMATION_MAX_CHARS = 20_000;
export const PROJECT_INFORMATION_TRUNCATED_MARK = "\n[… 项目信息已截断]";

export function limitProjectInformation(text: string): string {
  if (text.length <= PROJECT_INFORMATION_MAX_CHARS) return text;
  const contentLimit = PROJECT_INFORMATION_MAX_CHARS - PROJECT_INFORMATION_TRUNCATED_MARK.length;
  return `${text.slice(0, contentLimit)}${PROJECT_INFORMATION_TRUNCATED_MARK}`;
}
