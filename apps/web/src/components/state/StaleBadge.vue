<script setup lang="ts">
import { Hourglass } from 'lucide-vue-next';
</script>
<template>
  <span class="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning-foreground" title="本轮源站失败，显示的是上次成功的数据">
    <!-- 图标与筛选条、日历 chip 用同一个 lucide Hourglass（emoji 在各平台渲染不一致）。 -->
    <Hourglass class="size-3 shrink-0" aria-hidden="true" />
    数据可能过期
  </span>
</template>
