<script setup lang="ts">
import { LINE_NOTE_KINDS, MAX_LINE_NOTE_LENGTH, type LineNoteKind } from '@osvald/shared';
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonModal,
  IonText,
  IonTextarea,
  IonTitle,
  IonToolbar,
} from '@ionic/vue';

import { LINE_NOTE_HINTS, LINE_NOTE_LABELS } from '@/lib/line-note';
import { useNoteStore } from '@/stores/noteStore';

/** The form for the actor's note on one line. Draft and save live in `noteStore`. */
defineProps<{ lineText: string }>();

const notes = useNoteStore();

function onInput(kind: LineNoteKind, event: CustomEvent): void {
  const value: unknown = event.detail.value;
  notes.setDraft(kind, typeof value === 'string' ? value : '');
}
</script>

<template>
  <ion-modal
    :is-open="notes.isEditing"
    :can-dismiss="!notes.isSaving"
    @did-dismiss="notes.cancelEditing()"
  >
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-button :disabled="notes.isSaving" @click="notes.cancelEditing()">Cancel</ion-button>
        </ion-buttons>
        <ion-title>My note</ion-title>
        <ion-buttons slot="end">
          <ion-button :strong="true" :disabled="notes.isSaving" @click="notes.saveEditing()">
            Save
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>

    <ion-content class="ion-padding">
      <p class="note__line">{{ lineText }}</p>

      <ion-textarea
        v-for="kind in LINE_NOTE_KINDS"
        :key="kind"
        class="note__field"
        :value="notes.draft[kind]"
        :label="LINE_NOTE_LABELS[kind]"
        label-placement="stacked"
        :placeholder="LINE_NOTE_HINTS[kind]"
        :maxlength="MAX_LINE_NOTE_LENGTH"
        :auto-grow="true"
        :disabled="notes.isSaving"
        fill="outline"
        @ion-input="onInput(kind, $event)"
      />

      <ion-text v-if="notes.saveError !== null" color="danger">
        <p>{{ notes.saveError }}</p>
      </ion-text>

      <p class="note__privacy">Only you can see your notes. Clear every field to delete one.</p>
    </ion-content>
  </ion-modal>
</template>

<style scoped>
.note__line {
  margin: 0 0 1rem;
  font-family: var(--osvald-script-font-family);
  line-height: var(--osvald-script-line-height);
}

.note__field {
  margin-bottom: 1rem;
}

.note__privacy {
  font-size: 0.8125rem;
  color: var(--ion-color-medium);
}
</style>
