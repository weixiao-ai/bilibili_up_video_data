export function stableBvidJitter(bvid: string) {
  let hash = 2166136261;
  for (let index = 0; index < bvid.length; index += 1) {
    hash ^= bvid.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (((hash >>> 0) % 1001) / 1000 - 0.5) * 0.64;
}

export function formatMinutes(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function mergedPercentileLines(percentiles: Record<string, number | null>) {
  const grouped = new Map<number, string[]>();
  for (const [key, value] of Object.entries(percentiles)) {
    if (value === null || value <= 0) continue;
    const labels = grouped.get(value) ?? [];
    labels.push(key.toUpperCase());
    grouped.set(value, labels);
  }
  return [...grouped.entries()].map(([value, labels]) => ({ value, label: labels.join(" / ") }));
}

export function logRailPosition(value: number, values: number[]) {
  const positives = values.filter((item) => item > 0);
  if (!positives.length || value <= 0) return null;
  const min = Math.min(...positives);
  const max = Math.max(...positives);
  if (min === max) return 50;
  return Math.max(2, Math.min(98, ((Math.log(value) - Math.log(min)) / (Math.log(max) - Math.log(min))) * 100));
}

export function animationEnabled(prefersReducedMotion: boolean) {
  return !prefersReducedMotion;
}

export function paddedPositiveAxisMax(values: Array<number | null | undefined>) {
  const finite = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  return Math.max(1, Math.ceil((finite.length ? Math.max(...finite) : 0) * 112 / 100));
}

export function playbackAxisMax(
  current: Array<number | null | undefined>,
  yesterday: Array<number | null | undefined>,
) {
  return paddedPositiveAxisMax([...current, ...yesterday]);
}

export function mobileTrendAxisLabel(value: string, index: number, total: number, currentIndex: number) {
  if (index === currentIndex) return value;
  const lastIndex = total - 1;
  if (index === 0 && Math.abs(currentIndex) > 1) return value;
  if (index === lastIndex && Math.abs(currentIndex - lastIndex) > 1) return value;
  const step = Math.max(2, Math.ceil(total / 3));
  const safelySpaced = Math.abs(index - currentIndex) > 1 && index > 1 && index < lastIndex - 1;
  return index % step === 0 && safelySpaced ? value : "";
}
