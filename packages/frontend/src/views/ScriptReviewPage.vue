<script setup lang="ts">
import {
  IonBackButton,
  IonBadge,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonListHeader,
  IonNote,
  IonPage,
  IonSegment,
  IonSegmentButton,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonText,
  IonTitle,
  IonToggle,
  IonToolbar,
} from '@ionic/vue';
import { GENDERS, type Gender } from '@osvald/shared';
import { playOutline, stopOutline } from 'ionicons/icons';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import ReviewLineRow from '@/components/ReviewLineRow.vue';
import { GENDER_LABELS } from '@/lib/gender';
import { buildCharacterNames, countLinesByCharacter } from '@/lib/script';
import { STAGE_LABELS } from '@/lib/stage';
import { useReviewStore } from '@/stores/reviewStore';
import { useScriptStore } from '@/stores/scriptStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';

/**
 * Review: the editor's pass over an extracted script, before it is rehearsed
 * or sent to be voiced.
 *
 * Two tabs. "Lines" shows every line with filters (suspect lines, one
 * character, one scene) and edits text in place. "Cast" confirms each role's
 * gender and picks its voice, with a preview. Members are sent back to the
 * script page: they read and rehearse, they do not change text or voices.
 */
const props = defineProps<{ id: string }>();

const router = useRouter();
const scriptStore = useScriptStore();
const workspaceStore = useWorkspaceStore();
const review = useReviewStore();

type Tab = 'lines' | 'cast';
const tab = ref<Tab>('lines');

const script = computed(() => scriptStore.currentScript);
const characterNames = computed(() => buildCharacterNames(review.characters));
const lineCounts = computed(() => countLinesByCharacter(script.value?.scenes ?? []));

const canEdit = computed(
  () => script.value !== null && workspaceStore.canIn(script.value.workspaceId, 'script:edit'),
);

onMounted(async () => {
  review.reset();
  await Promise.all([
    workspaceStore.ensureLoaded(),
    scriptStore.fetchScriptDetail(props.id, { force: true }),
  ]);
  void review.loadVoices();
});

onBeforeUnmount(() => {
  review.reset();
});

// A member (or a script that is gone) has nothing to do here.
watch(
  [() => workspaceStore.workspaces.length, script, canEdit],
  () => {
    const isKnown = workspaceStore.workspaces.length > 0;
    if (isKnown && script.value !== null && !canEdit.value) {
      void router.replace({ name: 'script-detail', params: { id: props.id } });
    }
  },
  { immediate: true },
);

function speakerOf(characterId: string | null): string | null {
  return characterId === null ? null : (characterNames.value[characterId] ?? null);
}

function onTab(event: CustomEvent): void {
  const value: unknown = event.detail.value;
  if (value === 'lines' || value === 'cast') {
    tab.value = value;
  }
}

function filterByScene(event: CustomEvent): void {
  const value: unknown = event.detail.value;
  review.setFilter({ sceneId: typeof value === 'string' && value.length > 0 ? value : null });
}

function filterByCharacter(event: CustomEvent): void {
  const value: unknown = event.detail.value;
  review.setFilter({ characterId: typeof value === 'string' && value.length > 0 ? value : null });
}

function filterBySuspect(event: CustomEvent): void {
  review.setFilter({ suspectOnly: event.detail.checked === true });
}

function onGender(characterId: string, event: CustomEvent): void {
  const value: unknown = event.detail.value;
  const gender = GENDERS.find((option) => option === value);
  if (gender !== undefined) {
    void review.setGender(characterId, gender satisfies Gender);
  }
}

function onVoice(characterId: string, event: CustomEvent): void {
  const value: unknown = event.detail.value;
  void review.castVoice(characterId, typeof value === 'string' && value.length > 0 ? value : null);
}
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button :default-href="`/scripts/${id}`" />
        </ion-buttons>
        <ion-title>Review{{ script ? ` · ${script.title}` : '' }}</ion-title>
      </ion-toolbar>
      <ion-toolbar>
        <ion-segment :value="tab" @ion-change="onTab">
          <ion-segment-button value="lines">
            <ion-label>
              Lines
              <ion-badge v-if="review.suspectCount > 0" color="warning">
                {{ review.suspectCount }}
              </ion-badge>
            </ion-label>
          </ion-segment-button>
          <ion-segment-button value="cast">
            <ion-label>Cast</ion-label>
          </ion-segment-button>
        </ion-segment>
      </ion-toolbar>
    </ion-header>

    <ion-content :fullscreen="true">
      <div v-if="scriptStore.isLoading && script === null" class="centered">
        <ion-spinner name="crescent" />
      </div>

      <ion-text v-else-if="script === null" color="danger">
        <p class="pad">{{ scriptStore.error ?? 'This script could not be loaded.' }}</p>
      </ion-text>

      <template v-else>
        <ion-text v-if="!review.isEditable" color="medium">
          <p class="pad">
            This script is {{ STAGE_LABELS[script.stage] }}, so its text, genders and voices cannot
            be changed right now.
          </p>
        </ion-text>

        <ion-text v-if="review.error !== null" color="danger">
          <p class="pad">{{ review.error }}</p>
        </ion-text>

        <ion-note v-if="review.staleCount > 0" class="pad">
          {{ review.staleCount }} {{ review.staleCount === 1 ? 'line' : 'lines' }} to regenerate.
        </ion-note>

        <!-- Lines -->
        <template v-if="tab === 'lines'">
          <ion-list :inset="true">
            <ion-item>
              <ion-select
                :value="review.filter.sceneId ?? ''"
                label="Scene"
                label-placement="stacked"
                interface="popover"
                @ion-change="filterByScene"
              >
                <ion-select-option value="">All scenes</ion-select-option>
                <ion-select-option v-for="scene in script.scenes" :key="scene.id" :value="scene.id">
                  {{ scene.number }}
                </ion-select-option>
              </ion-select>
            </ion-item>
            <ion-item>
              <ion-select
                :value="review.filter.characterId ?? ''"
                label="Character"
                label-placement="stacked"
                interface="popover"
                @ion-change="filterByCharacter"
              >
                <ion-select-option value="">Everyone</ion-select-option>
                <ion-select-option
                  v-for="character in script.characters"
                  :key="character.id"
                  :value="character.id"
                >
                  {{ character.name }}
                </ion-select-option>
              </ion-select>
            </ion-item>
            <ion-item lines="none">
              <ion-toggle
                :checked="review.filter.suspectOnly"
                :disabled="review.suspectCount === 0 && !review.filter.suspectOnly"
                @ion-change="filterBySuspect"
              >
                Suspect lines only ({{ review.suspectCount }})
              </ion-toggle>
            </ion-item>
          </ion-list>

          <ion-note class="pad">
            {{ review.matchingCount }} {{ review.matchingCount === 1 ? 'line' : 'lines' }}
            <template v-if="review.revisedCount > 0"> · {{ review.revisedCount }} edited </template>
          </ion-note>

          <ion-text v-if="review.matchingCount === 0" color="medium">
            <p class="pad">No line matches these filters.</p>
          </ion-text>

          <section v-for="group in review.page.groups" :key="group.scene.id">
            <ion-list-header>
              <ion-label>
                {{ group.scene.number }}
                <template v-if="group.scene.title !== group.scene.number">
                  · {{ group.scene.title }}
                </template>
              </ion-label>
            </ion-list-header>
            <review-line-row
              v-for="row in group.rows"
              :key="row.line.id"
              :row="row"
              :speaker-name="speakerOf(row.line.characterId)"
              :editable="review.isEditable"
              :is-editing="review.editingLineId === row.line.id"
              :draft="review.draft"
              :is-saving="review.isSaving"
              @start="review.startEditing(row.line)"
              @cancel="review.cancelEditing()"
              @save="review.saveEditing()"
              @restore="review.restoreOriginal(row.line)"
              @update:draft="review.draft = $event"
            />
          </section>

          <div v-if="review.page.hidden > 0" class="more">
            <ion-button fill="outline" size="small" @click="review.showMore()">
              Show more ({{ review.page.hidden }} left)
            </ion-button>
          </div>
        </template>

        <!-- Cast -->
        <template v-else>
          <ion-text v-if="review.voiceError !== null" color="warning">
            <p class="pad">
              The speech server's voices could not be loaded: {{ review.voiceError }}
              <ion-button size="small" fill="clear" @click="review.loadVoices()">Retry</ion-button>
            </p>
          </ion-text>

          <ion-list :inset="true">
            <ion-item v-for="character in script.characters" :key="character.id">
              <ion-label class="cast__name">
                <h3>{{ character.name }}</h3>
                <ion-note>
                  {{ lineCounts[character.id] ?? 0 }} lines ·
                  {{ character.genderSource === 'manual' ? 'gender confirmed' : 'gender guessed' }}
                </ion-note>
              </ion-label>

              <ion-select
                class="cast__gender"
                :value="character.gender"
                :disabled="!review.isEditable"
                label="Gender"
                label-placement="stacked"
                interface="popover"
                :aria-label="`Gender of ${character.name}`"
                @ion-change="onGender(character.id, $event)"
              >
                <ion-select-option v-for="option in GENDERS" :key="option" :value="option">
                  {{ GENDER_LABELS[option] }}
                </ion-select-option>
              </ion-select>

              <ion-select
                class="cast__voice"
                :value="character.voiceId ?? ''"
                :disabled="!review.isEditable || review.isLoadingVoices"
                label="Voice"
                label-placement="stacked"
                interface="popover"
                :aria-label="`Voice of ${character.name}`"
                @ion-change="onVoice(character.id, $event)"
              >
                <ion-select-option value="">Not cast (picked by gender)</ion-select-option>
                <ion-select-option
                  v-for="voice in review.voicesFor(character)"
                  :key="voice.id"
                  :value="voice.id"
                >
                  {{ voice.name }}
                  <template v-if="voice.gender !== 'unknown'"> ({{ voice.gender }})</template>
                </ion-select-option>
              </ion-select>

              <ion-button
                slot="end"
                fill="clear"
                size="small"
                :disabled="character.voiceId === null"
                :aria-label="`Preview the voice of ${character.name}`"
                @click="
                  character.voiceId !== null && review.previewVoice(character.id, character.voiceId)
                "
              >
                <ion-icon
                  slot="icon-only"
                  :icon="review.previewingCharacterId === character.id ? stopOutline : playOutline"
                />
              </ion-button>
            </ion-item>
          </ion-list>

          <ion-note class="pad">
            A cast voice is what every member hears for that role in rehearsal. Roles left uncast
            are given a voice by gender on each device.
          </ion-note>
        </template>
      </template>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.centered {
  display: flex;
  justify-content: center;
  padding: 3rem 0;
}

.pad {
  display: block;
  padding: 0.75rem 1.5rem;
}

.more {
  display: flex;
  justify-content: center;
  padding: 1rem 0 2rem;
}

.cast__name h3 {
  font-weight: 600;
}

.cast__gender {
  flex: 0 0 7rem;
  margin-left: 0.5rem;
}

.cast__voice {
  flex: 1 1 11rem;
  margin-left: 0.5rem;
}
</style>
