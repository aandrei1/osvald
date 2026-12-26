<script setup lang="ts">
import type { Line, LineNote } from '@osvald/shared';
import { IonIcon } from '@ionic/vue';
import { createOutline } from 'ionicons/icons';
import { computed } from 'vue';

import { noteEntries } from '@/lib/line-note';

/**
 * One line of a scene in the rehearsal transcript.
 *
 * Three states have to be distinguishable at a glance while the actor is
 * looking up from the page: whose line it is, whether it is the current one,
 * and — for the actor's own lines — whether the text is being withheld as a
 * cue. Stage directions are set apart so they are never mistaken for dialogue.
 */
const props = defineProps<{
  line: Line;
  speakerName: string | null;
  isCurrent: boolean;
  isMine: boolean;
  /** Withhold the text and show `cue` instead. */
  isHidden: boolean;
  cue: string;
  /** The role has an Azure voice but this line has no audio, so an offline voice reads it. */
  isOffline?: boolean;
  /** The actor's own note on this line. */
  note: LineNote | null;
  /** Off until the notes have loaded. */
  canEditNote: boolean;
}>();

defineEmits<{ select: []; editNote: [] }>();

const isDirection = computed(() => props.line.type === 'direction');
const visibleNotes = computed(() => noteEntries(props.note, props.isHidden));
</script>

<template>
  <div
    class="line"
    :class="{
      'line--current': isCurrent,
      'line--mine': isMine,
      'line--direction': isDirection,
    }"
  >
    <button type="button" class="line__body" @click="$emit('select')">
      <span v-if="isDirection" class="line__direction">{{ line.text }}</span>

      <template v-else>
        <span class="line__speaker">{{ speakerName ?? line.speakerLabel ?? 'Unknown' }}</span>

        <span v-if="isHidden" class="line__hidden">
          <span class="line__cue">{{ cue }}</span>
          <span class="line__hidden-note">your line — hidden</span>
        </span>
        <span v-else class="line__text">{{ line.text }}</span>
        <span v-if="isOffline === true" class="line__offline"
          >offline voice — no audio generated</span
        >
      </template>

      <span v-if="visibleNotes.length > 0" class="line__notes">
        <span v-for="entry in visibleNotes" :key="entry.kind" class="line__note">
          <span class="line__note-label">{{ entry.label }}</span> {{ entry.text }}
        </span>
      </span>
    </button>

    <button
      v-if="canEditNote"
      type="button"
      class="line__edit-note"
      :class="{ 'line__edit-note--filled': note !== null }"
      :aria-label="note === null ? 'Add a note' : 'Edit my note'"
      @click="$emit('editNote')"
    >
      <ion-icon :icon="createOutline" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
.line {
  display: flex;
  align-items: flex-start;
  border-left: 3px solid transparent;
}

.line__body {
  flex: 1;
  min-width: 0;
  margin: 0;
  padding: 0.625rem 0.5rem 0.625rem 1.25rem;
  border: 0;
  background: none;
  font: inherit;
  text-align: left;
  color: var(--ion-text-color);
  cursor: pointer;
}

.line--current {
  background: var(--ion-color-step-100);
  border-left-color: var(--ion-color-primary);
}

.line--mine {
  border-left-color: var(--ion-color-step-350);
}

.line--current.line--mine {
  border-left-color: var(--ion-color-warning);
}

.line__speaker {
  display: block;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ion-color-medium);
  margin-bottom: 0.125rem;
}

.line--mine .line__speaker {
  color: var(--ion-color-warning-shade);
}

.line__text {
  display: block;
  font-family: var(--osvald-script-font-family);
  font-size: var(--osvald-script-font-size);
  line-height: var(--osvald-script-line-height);
}

.line__direction {
  display: block;
  font-style: italic;
  font-size: 0.875rem;
  color: var(--ion-color-medium);
  line-height: 1.45;
}

.line__hidden {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.line__cue {
  font-style: italic;
  color: var(--ion-color-medium);
}

.line__offline {
  display: block;
  margin-top: 0.25rem;
  font-size: 0.6875rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ion-color-warning-shade);
}

.line__notes {
  display: block;
  margin-top: 0.375rem;
  padding-left: 0.625rem;
  border-left: 2px solid var(--ion-color-tertiary);
}

.line__note {
  display: block;
  font-size: 0.875rem;
  line-height: 1.4;
  white-space: pre-line;
  overflow-wrap: anywhere;
}

.line__note-label {
  font-weight: 600;
  color: var(--ion-color-tertiary);
}

.line__edit-note {
  flex: none;
  min-width: 2.75rem;
  min-height: 2.75rem;
  border: 0;
  background: none;
  font-size: 1.125rem;
  color: var(--ion-color-medium);
  cursor: pointer;
}

.line__edit-note--filled {
  color: var(--ion-color-tertiary);
}

.line__hidden-note {
  font-size: 0.6875rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ion-color-step-450);
}
</style>
