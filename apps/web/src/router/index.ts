import { createRouter, createWebHistory } from 'vue-router';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'dashboard', component: () => import('@/views/DashboardView.vue'), meta: { title: '总览' } },
    { path: '/calendar', name: 'calendar', component: () => import('@/views/CalendarView.vue'), meta: { title: '日历' } },
    { path: '/todos', name: 'todos', component: () => import('@/views/TodosView.vue'), meta: { title: '待办' } },
    { path: '/recurring', name: 'recurring', component: () => import('@/views/RecurringView.vue'), meta: { title: '周期任务' } },
    { path: '/candidates', name: 'candidates', component: () => import('@/views/CandidatesView.vue'), meta: { title: '候选核对' } },
    { path: '/subscriptions', name: 'subscriptions', component: () => import('@/views/SubscriptionsView.vue'), meta: { title: '月卡' } },
    { path: '/games/:gameServerId?', name: 'game', component: () => import('@/views/GameDetailView.vue'), meta: { title: '游戏详情' } },
    { path: '/settings', name: 'settings', component: () => import('@/views/SettingsView.vue'), meta: { title: '设置' } },
    { path: '/setup', name: 'setup', component: () => import('@/views/SetupView.vue'), meta: { title: '首次设置' } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
  scrollBehavior: () => ({ top: 0 }),
});

router.afterEach((to) => {
  const title = (to.meta.title as string | undefined) ?? '';
  document.title = title ? `${title} · Gacha Center` : 'Gacha Center';
});

export default router;
