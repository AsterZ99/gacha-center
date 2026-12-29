<script setup lang="ts">
import { ExternalLink, FileText } from 'lucide-vue-next';
import type { CandidateDto } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import TrustBadge from '@/components/state/TrustBadge.vue';

defineProps<{ candidate: CandidateDto }>();
</script>

<template>
  <section class="mt-2.5 rounded-lg border border-border/70 bg-muted/25 px-2.5 py-2" aria-label="来源与证据">
    <div class="flex flex-wrap items-center gap-1.5">
      <Badge variant="muted">{{ candidate.sourceLabel }}</Badge>
      <TrustBadge :trust="candidate.sourceTrust" />
      <a
        v-if="candidate.sourceUrl"
        :href="candidate.sourceUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="ml-auto inline-flex items-center gap-1 text-2xs text-primary hover:underline"
      >
        打开来源 <ExternalLink class="size-3" />
      </a>
    </div>
    <p v-if="candidate.sourceKey || candidate.sourceNamespace" class="mt-1.5 break-all text-2xs text-muted-foreground">
      身份：{{ candidate.sourceKey ?? '' }}
      <template v-if="candidate.sourceNamespace">{{ candidate.sourceNamespace }} / {{ candidate.sourceNoticeId ?? '—' }} / {{ candidate.sourceItemId ?? '—' }}</template>
    </p>
    <div v-if="candidate.evidence" class="mt-1.5 flex gap-1.5 text-xs text-muted-foreground">
      <FileText class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <p class="whitespace-pre-wrap break-words">{{ candidate.evidence }}</p>
    </div>
    <p v-else class="mt-1.5 text-2xs text-muted-foreground">Agent 未附额外证据；请以来源链接为准。</p>
  </section>
</template>
