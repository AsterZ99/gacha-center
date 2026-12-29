// 游戏详情页展示用类型（页面负责取数，子组件只渲染）。
import type { EventDto, SyncStatusResponse } from '@gacha-center/shared';

export type SyncStatusItem = SyncStatusResponse['items'][number];

export type TimelineGroupKey = 'active' | 'upcoming' | 'ended';

export interface TimelineGroup {
  key: TimelineGroupKey;
  label: string;
  description: string;
  items: EventDto[];
}

export type SyncSide = 'gacha' | 'event';