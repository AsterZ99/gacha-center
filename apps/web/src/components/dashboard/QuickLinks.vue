<script setup lang="ts">
import { CalendarClock, CalendarDays, ClipboardCheck, CreditCard, ListTodo, Settings } from 'lucide-vue-next';
import Card from '@/components/ui/Card.vue';

const links = [
  { to: '/calendar', label: '活动日历', hint: '按游戏 / 区服筛选', icon: CalendarDays },
  { to: '/todos', label: '个人待办', hint: '完成 / 领取 / 忽略', icon: ListTodo },
  { to: '/recurring', label: '周期任务', hint: '周常 / 月常重置', icon: CalendarClock },
  { to: '/candidates', label: '候选核对', hint: '正式值 / 候选值 / 证据', icon: ClipboardCheck },
  { to: '/subscriptions', label: '月卡管理', hint: '到期日与续费记录', icon: CreditCard },
  { to: '/settings', label: '设置', hint: 'token / 主题 / 数据源', icon: Settings },
] as const;
</script>

<template>
  <!-- 桌面端隐藏：侧栏已有同样 6 项；只在移动端（没有侧栏）保留。 -->
  <section aria-label="快捷入口" class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:hidden">
    <RouterLink
      v-for="link in links"
      :key="link.to"
      :to="link.to"
      class="group block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
    >
      <Card class="h-full transition-colors group-hover:border-primary/40">
        <div class="flex items-center gap-3 p-3.5">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-md bg-accent text-accent-foreground">
            <component :is="link.icon" class="size-4.5" />
          </span>
          <span class="min-w-0">
            <span class="block text-sm font-medium">{{ link.label }}</span>
            <span class="block truncate text-2xs text-muted-foreground">{{ link.hint }}</span>
          </span>
        </div>
      </Card>
    </RouterLink>
  </section>
</template>