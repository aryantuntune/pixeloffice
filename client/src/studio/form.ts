import { LAYOUT_LIMITS } from "@pixeloffice/shared";
import { element } from "./inspector";

export function dimension(value: number, min = 1, max: number = LAYOUT_LIMITS.side): HTMLInputElement {
  const input = element("input");
  input.type = "number";
  input.required = true;
  input.min = String(min);
  input.max = String(max);
  input.value = String(value);
  input.inputMode = "numeric";
  return input;
}

export function field(label: string, input: HTMLElement) {
  const wrapper = element("label", label);
  wrapper.append(input);
  return wrapper;
}

export function row(...items: HTMLElement[]): HTMLDivElement {
  const line = element("div");
  line.className = "ms-floor-row";
  line.append(...items);
  return line;
}

export function selectField(labels: Record<string, string>, current: string) {
  const input = element("select");
  for (const key of Object.keys(labels)) input.add(new Option(labels[key], key));
  input.value = current;
  return input;
}
