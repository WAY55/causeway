/** 极简事件总线：主机列表变化、主题变化等跨模块通知。 */

type Handler = () => void;

const handlers = new Map<string, Set<Handler>>();

export type BusEvent = "hosts" | "theme" | "lock";

export function onBus(event: BusEvent, handler: Handler): () => void {
  let set = handlers.get(event);
  if (!set) {
    set = new Set();
    handlers.set(event, set);
  }
  set.add(handler);
  return () => set?.delete(handler);
}

export function emitBus(event: BusEvent): void {
  handlers.get(event)?.forEach((handler) => handler());
}
