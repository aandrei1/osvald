<script setup lang="ts">
import {
  IonBackButton,
  IonBadge,
  IonButton,
  IonButtons,
  IonChip,
  IonContent,
  IonFooter,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonNote,
  IonPage,
  IonProgressBar,
  IonSpinner,
  IonText,
  IonTitle,
  IonToolbar,
  alertController,
} from '@ionic/vue';
import { canRunStep, isRehearsableStage, isReviewStage } from '@osvald/shared';
import {
  createOutline,
  musicalNotesOutline,
  playCircleOutline,
  playForwardOutline,
  refreshOutline,
  stopCircleOutline,
  trashOutline,
} from 'ionicons/icons';
import { computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';

import { describeLoss } from '@/lib/loss-summary';
import { describeEstimate, formatDuration, linesNeedingAudio } from '@/lib/synthesis';
import { STAGE_COLORS, STAGE_LABELS } from '@/lib/stage';
import { useScriptStore } from '@/stores/scriptStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';

/**
 * One script: its cast and its scenes.
 *
 * This is also where an extraction is watched. A script arrives here moments
 * after upload, still `extracting`, so the page has to be useful while there is
 * nothing to show yet — and has to explain a failure well enough to act on.
 */
const props = defineProps<{ id: string }>();

const router = useRouter();
const scriptStore = useScriptStore();
const workspaceStore = useWorkspaceStore();

const script = computed(() => scriptStore.currentScript);
/** Reparse and delete are the editor's; the server refuses them to members anyway. */
const canReparse = computed(
  () => script.value !== null && workspaceStore.canIn(script.value.workspaceId, 'script:reparse'),
);
const canDelete = computed(
  () => script.value !== null && workspaceStore.canIn(script.value.workspaceId, 'script:delete'),
);
/** Text, genders and voices are the editor's to review, while the script is in review or ready. */
const canReview = computed(
  () =>
    script.value !== null &&
    isReviewStage(script.value.stage) &&
    workspaceStore.canIn(script.value.workspaceId, 'script:edit'),
);
/** Estimate, generate, stop and resume are the editor's: the characters are billed to the workspace. */
const canSynthesize = computed(
  () =>
    script.value !== null && workspaceStore.canIn(script.value.workspaceId, 'script:synthesize'),
);
/** Azure-voiced lines whose audio is missing or stale, which a submit would generate. */
const linesWithoutAudio = computed(() =>
  script.value === null ? 0 : linesNeedingAudio(script.value).length,
);
const canGenerate = computed(
  () =>
    canSynthesize.value &&
    script.value !== null &&
    canRunStep('submitForSynthesis', script.value.stage) &&
    linesWithoutAudio.value > 0,
);
const progress = computed(() =>
  scriptStore.synthesisProgress?.scriptId === props.id ? scriptStore.synthesisProgress : null,
);
/** Share of the run done, or `null` before the run's size is known. */
const progressFraction = computed(() => {
  const current = progress.value;
  if (current === null || current.totalLines === 0) {
    return null;
  }
  return (current.totalLines - current.remainingLines) / current.totalLines;
});
const isPending = computed(() => script.value?.stage === 'extracting');
const isReady = computed(() => script.value !== null && isRehearsableStage(script.value.stage));

const lineTotal = computed(() =>
  (script.value?.scenes ?? []).reduce((total, scene) => total + scene.lines.length, 0),
);

onMounted(() => {
  void workspaceStore.ensureLoaded();
  void scriptStore.fetchScriptDetail(props.id, { force: true });

  // A reload while a parse is running must pick the watch back up.
  scriptStore.watchParsing(props.id);
});

/**
 * Opens the rehearsal view, either over the whole script or over one scene.
 *
 * The scene travels in the query rather than the path: it is a mode the same
 * rehearsal runs in, and keeping one route means a shared link, a reload or a
 * back-navigation all land in the same place.
 */
function startRehearsal(sceneId?: string): void {
  void router.push({
    name: 'rehearsal',
    params: { id: props.id },
    query: sceneId === undefined ? {} : { scene: sceneId },
  });
}

/** Every reparse is confirmed against what it would replace, whatever the stage. */
async function confirmReparse(): Promise<void> {
  const summary = await scriptStore.previewLoss(props.id, 'reparse');
  if (summary === null) {
    return;
  }

  const alert = await alertController.create({
    header: 'Parse the PDF again?',
    message: describeLoss(summary, 'reparse').join(' '),
    buttons: [
      { text: 'Cancel', role: 'cancel' },
      {
        text: 'Parse again',
        handler: () => {
          void scriptStore.reparseScript(props.id);
        },
      },
    ],
  });

  await alert.present();
}

/** Shows what generating would spend and only starts after the editor confirms. */
async function confirmGenerate(): Promise<void> {
  const estimate = await scriptStore.fetchSynthesisEstimate(props.id);
  if (estimate === null) {
    return;
  }

  const alert = await alertController.create({
    header: 'Generate the audio?',
    message: describeEstimate(estimate).join(' '),
    buttons:
      estimate.lineCount === 0
        ? [{ text: 'OK', role: 'cancel' }]
        : [
            { text: 'Cancel', role: 'cancel' },
            {
              text: 'Generate',
              handler: () => {
                void scriptStore.submitSynthesis(props.id);
              },
            },
          ],
  });

  await alert.present();
}

async function confirmDelete(): Promise<void> {
  const summary = await scriptStore.previewLoss(props.id, 'delete');
  if (summary === null) {
    return;
  }

  const alert = await alertController.create({
    header: 'Delete this script?',
    message: [...describeLoss(summary, 'delete'), 'This cannot be undone.'].join(' '),
    buttons: [
      { text: 'Cancel', role: 'cancel' },
      {
        text: 'Delete',
        role: 'destructive',
        handler: () => {
          void scriptStore.deleteScript(props.id).then((ok) => {
            if (ok) {
              void router.replace({ name: 'home' });
            }
          });
        },
      },
    ],
  });

  await alert.present();
}
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/" />
        </ion-buttons>
        <ion-title>{{ script?.title ?? 'Script' }}</ion-title>
        <ion-buttons v-if="canDelete" slot="end">
          <ion-button fill="clear" size="small" aria-label="Delete script" @click="confirmDelete">
            <ion-icon slot="icon-only" :icon="trashOutline" />
          </ion-button>
        </ion-buttons>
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
        <!-- Parsing in progress: the only thing worth showing is progress. -->
        <div v-if="isPending" class="status-panel">
          <ion-progress-bar type="indeterminate" />
          <h2>Reading the script</h2>
          <p>Extracting the text and splitting it into scenes and lines.</p>
          <ion-note>
            A scanned PDF goes through OCR, which can take a few minutes. This page updates itself.
          </ion-note>
        </div>

        <div v-else-if="script.stage === 'failed'" class="status-panel status-panel--error">
          <h2>Parsing failed</h2>
          <p>{{ script.parseError ?? 'No further detail was recorded.' }}</p>
          <ion-button v-if="canReparse" fill="outline" size="small" @click="confirmReparse">
            <ion-icon slot="start" :icon="refreshOutline" />
            Try again
          </ion-button>
        </div>

        <ion-list v-else :inset="true">
          <ion-item lines="none">
            <ion-label>
              <h2>{{ script.title }}</h2>
              <p v-if="script.author !== null">{{ script.author }}</p>
              <ion-note>
                {{ script.scenes.length }} scenes · {{ lineTotal }} lines ·
                {{ script.characters.length }} characters
                <template v-if="script.pageCount !== null">
                  · {{ script.pageCount }} {{ script.pageCount === 1 ? 'page' : 'pages' }}
                </template>
              </ion-note>
            </ion-label>
            <ion-badge slot="end" :color="STAGE_COLORS[script.stage]">
              {{ STAGE_LABELS[script.stage] }}
            </ion-badge>
          </ion-item>
        </ion-list>

        <template v-if="isReady">
          <ion-text v-if="scriptStore.error !== null" color="danger">
            <p class="pad">{{ scriptStore.error }}</p>
          </ion-text>

          <!-- Audio generation: running, paused for the budget, or lines still to generate. -->
          <div v-if="script.stage === 'synthesizing'" class="status-panel">
            <ion-progress-bar
              :type="progressFraction === null ? 'indeterminate' : 'determinate'"
              :value="progressFraction ?? 0"
            />
            <h2>Generating audio</h2>
            <p v-if="progress !== null">
              {{ progress.totalLines - progress.remainingLines }} of {{ progress.totalLines }} lines
              done<template v-if="progress.etaSeconds !== null">
                · {{ formatDuration(progress.etaSeconds) }} left</template
              >.
            </p>
            <ion-note>
              You can rehearse meanwhile: lines without audio yet are read with an offline voice.
            </ion-note>
            <div v-if="canSynthesize" class="status-panel__actions">
              <ion-button fill="outline" size="small" @click="scriptStore.stopSynthesis(id)">
                <ion-icon slot="start" :icon="stopCircleOutline" />
                Stop
              </ion-button>
            </div>
          </div>

          <div v-else-if="script.stage === 'paused_budget'" class="status-panel">
            <h2>Audio paused</h2>
            <p>
              This month's character budget ran out. {{ linesWithoutAudio }}
              {{ linesWithoutAudio === 1 ? 'line has' : 'lines have' }} no audio yet and
              {{ linesWithoutAudio === 1 ? 'is' : 'are' }} read with an offline voice. Audio already
              generated is kept.
            </p>
            <ion-note>Resume once the budget allows it, usually next month.</ion-note>
            <div v-if="canSynthesize" class="status-panel__actions">
              <ion-button size="small" @click="scriptStore.resumeSynthesis(id)">
                <ion-icon slot="start" :icon="playForwardOutline" />
                Resume
              </ion-button>
              <ion-button fill="outline" size="small" @click="scriptStore.stopSynthesis(id)">
                <ion-icon slot="start" :icon="stopCircleOutline" />
                Stop
              </ion-button>
            </div>
          </div>

          <div v-else-if="linesWithoutAudio > 0" class="status-panel">
            <h2>
              {{ linesWithoutAudio }}
              {{ linesWithoutAudio === 1 ? 'line' : 'lines' }}
              {{ script.stage === 'ready' ? 'to regenerate' : 'without audio' }}
            </h2>
            <p>
              {{
                script.stage === 'ready'
                  ? 'Their text or voice changed since the audio was made.'
                  : 'These lines have an Azure voice but no audio yet.'
              }}
              Until then, an offline voice reads them in the rehearsal.
            </p>
            <div v-if="canGenerate" class="status-panel__actions">
              <ion-button size="small" @click="confirmGenerate">
                <ion-icon slot="start" :icon="musicalNotesOutline" />
                Generate audio
              </ion-button>
            </div>
          </div>

          <section v-if="script.characters.length > 0" class="cast">
            <h3>Cast</h3>
            <div class="cast__chips">
              <ion-chip v-for="character in script.characters" :key="character.id" outline>
                {{ character.name }}
              </ion-chip>
            </div>
          </section>

          <section class="scenes-head">
            <h3>Scenes</h3>
            <ion-note>Tap one to rehearse it on its own.</ion-note>
          </section>

          <ion-list :inset="true">
            <ion-item
              v-for="scene in script.scenes"
              :key="scene.id"
              button
              :detail="false"
              lines="inset"
              @click="startRehearsal(scene.id)"
            >
              <ion-label class="scene">
                <h3>{{ scene.number }}</h3>
                <p v-if="scene.title !== scene.number">{{ scene.title }}</p>
                <ion-note>
                  {{ scene.lines.length }} lines
                  <template v-if="scene.pageStart !== null">
                    · p.{{ scene.pageStart
                    }}<template v-if="scene.pageEnd !== scene.pageStart"
                      >–{{ scene.pageEnd }}</template
                    >
                  </template>
                </ion-note>
              </ion-label>
              <ion-icon
                slot="end"
                :icon="playCircleOutline"
                color="primary"
                aria-hidden="true"
                class="scene__play"
              />
            </ion-item>
          </ion-list>

          <div class="secondary">
            <ion-button
              v-if="canReview"
              fill="outline"
              size="small"
              @click="router.push({ name: 'script-review', params: { id } })"
            >
              <ion-icon slot="start" :icon="createOutline" />
              Review text and voices
            </ion-button>
            <ion-button
              v-if="canReparse && script.sourceFileName !== null && script.description === null"
              fill="clear"
              size="small"
              @click="confirmReparse"
            >
              <ion-icon slot="start" :icon="refreshOutline" />
              Parse again
            </ion-button>
          </div>
        </template>
      </template>
    </ion-content>

    <ion-footer v-if="isReady">
      <ion-toolbar>
        <ion-button expand="block" class="ion-margin-horizontal" @click="startRehearsal()">
          <ion-icon slot="start" :icon="playCircleOutline" />
          Rehearse the whole script
        </ion-button>
      </ion-toolbar>
    </ion-footer>
  </ion-page>
</template>

<style scoped>
.centered {
  display: flex;
  justify-content: center;
  padding: 3rem 0;
}

.pad {
  padding: 1.5rem;
}

.status-panel {
  margin: 1rem;
  padding: 1.5rem;
  border-radius: 0.75rem;
  background: var(--ion-color-step-50);
  text-align: center;
}

.status-panel h2 {
  margin: 1rem 0 0.5rem;
  font-size: 1.125rem;
}

.status-panel p {
  margin: 0 0 0.5rem;
  color: var(--ion-color-medium);
  font-size: 0.9375rem;
}

.status-panel__actions {
  display: flex;
  justify-content: center;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.status-panel--error h2 {
  color: var(--ion-color-danger);
  margin-top: 0;
}

.status-panel--error p {
  word-break: break-word;
}

.cast {
  padding: 0 1.5rem;
}

.cast h3 {
  margin: 0 0 0.5rem;
  font-size: 0.8125rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ion-color-medium);
}

.cast__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}

.scenes-head {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  flex-wrap: wrap;
  padding: 0.5rem 1.5rem 0;
}

.scenes-head h3 {
  margin: 0;
  font-size: 0.8125rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ion-color-medium);
}

.scene h3 {
  font-weight: 600;
}

.scene__play {
  font-size: 1.375rem;
}

.secondary {
  display: flex;
  justify-content: center;
  padding-bottom: 1rem;
}
</style>
