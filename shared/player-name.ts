export const nameError = "Введите имя длиной от 1 до 24 символов.";

export function normalizePlayerName(value: unknown): string | undefined {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  return name && name.length <= 24 && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : undefined;
}
