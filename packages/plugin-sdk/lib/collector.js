export function defineEntryCollector(definition) {
    return definition;
}
/** 恒等 helper：让插件模块获得类型检查与可读的声明形态。 */
export function defineSideCollector(definition) {
    return definition;
}
export function definePluginModule(module) {
    return module;
}
/** 复用通用 core 采集器的固定引用。 */
export const CORE_COLLECTOR_REF = 'gacha-calendar-core';
export const CORE_COLLECTOR = { kind: 'core', ref: CORE_COLLECTOR_REF };
