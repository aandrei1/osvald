<script setup lang="ts">
import { LINE_SUSPICION_LABELS } from '@osvald/shared';
import { IonButton, IonChip, IonTextarea } from '@ionic/vue';
import { computed } from 'vue';

import type { ReviewRow } from '@/lib/review';

/**
 * One line in the review list.
 *
 * Shows the speaker, the text and why the line looks suspect; tapping it (for
 * the editor) opens a textarea in place. The component holds no state: the
 * draft and the save live in `reviewStore`.
 */
const props = defineProps<{
  row: ReviewRow;
  speakerName: string | null;
  editable: boolean;
  isEditing: boolean;
  draft: string;
  isSaving: boolean;
}>();

const emit = defineEmits<{
  start: [];
  cancel: [];
  save: [];
  restore: [];
  'update:draft': [value: string];
}>();

const isDirection = computed(() => props.row.line.type === 'direction');
const isRevised = computed(() => props.row.line.originalText !== null);
const needsAudio = computed(() => props.row.line.audioState === 'stale');

function onInput(event: CustomEvent): void {
  const value: unknown = event.detail.value;
  emit('update:draft', typeof value === 'string' ? value : '');
}
</script>

<template>
  <div
    class="row"
    :class="{
      'row--direction': isDirection,
      'row--suspect': row.suspicions.length > 0,
      'row--editable': editable && !isEditing,
    }"
  >
    <template v-if="isEditing">
      <span class="row__speaker">{{
        speakerName ?? row.line.speakerLabel ?? 'Stage direction'
      }}</span>
      <ion-textarea
        :value="draft"
        :auto-grow="true"
        :disabled="isSaving"
        fill="outline"
        aria-label="Line text"
        @ion-input="onInput"
      />
      <p v-if="row.line.originalText !== null" class="row__original">
        Extracted as: {{ row.line.originalText }}
      </p>
      <div class="row__actions">
        <ion-button size="small" :disabled="isSaving" @click="emit('save')">Save</ion-button>
        <ion-button size="small" fill="clear" :disabled="isSaving" @click="emit('cancel')">
          Cancel
        </ion-button>
        <ion-button
          v-if="row.line.originalText !== null"
          size="small"
          fill="clear"
          color="medium"
          :disabled="isSaving"
          @click="emit('restore')"
        >
          Restore extracted text
        </ion-button>
      </div>
    </template>

    <button v-else type="button" class="row__body" :disabled="!editable" @click="emit('start')">
      <span class="row__speaker">{{
        speakerName ?? row.line.speakerLabel ?? 'Stage direction'
      }}</span>
      <span class="row__text" :class="{ 'row__text--direction': isDirection }">
        {{ row.line.text }}
      </span>
      <span v-if="row.suspicions.length > 0 || isRevised || needsAudio" class="row__flags">
        <ion-chip v-for="reason in row.suspicions" :key="reason" color="warning" outline>
          {{ LINE_SUSPICION_LABELS[reason] }}
        </ion-chip>
        <ion-chip v-if="isRevised" color="primary" outline>edited</ion-chip>
        <ion-chip v-if="needsAudio" color="medium" outline>audio to regenerate</ion-chip>
      </span>
    </button>
  </div>
</template>

<style scoped>
.row {
  padding: 0.5rem 1.25rem;
  border-left: 3px solid transparent;
}

.row--suspect {
  border-left-color: var(--ion-color-warning);
}

.row__body {
  display: block;
  width: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  text-align: left;
  color: var(--ion-text-color);
}

.row--editable .row__body {
  cursor: pointer;
}

.row__speaker {
  display: block;
  margin-bottom: 0.125rem;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ion-color-medium);
}

.row__text {
  display: block;
  line-height: 1.45;
}

.row__text--direction {
  font-style: italic;
  color: var(--ion-color-medium);
}

.row__flags {
  display: flex;
  flex-wrap: wrap;
  margin-top: 0.25rem;
}

.row__flags ion-chip {
  margin: 0 0.25rem 0 0;
  min-height: 1.5rem;
  font-size: 0.75rem;
}

.row__original {
  margin: 0.5rem 0 0;
  font-size: 0.8125rem;
  color: var(--ion-color-medium);
}

.row__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  margin-top: 0.5rem;
}
</style>
