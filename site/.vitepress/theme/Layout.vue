<script setup lang="ts">
import { useRoute } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import { onMounted, onUnmounted, watch } from 'vue';

import { installA11y } from './a11y';
import { installMermaid, type MermaidInstaller } from './mermaid';

// biome-ignore lint/correctness/noUnusedVariables: the template references this, which Biome does not analyse.
const DefaultLayout = DefaultTheme.Layout;

let uninstall: (() => void) | undefined;
let mermaid: MermaidInstaller | undefined;

const route = useRoute();

onMounted(() => {
  uninstall = installA11y();
  mermaid = installMermaid();
});

watch(
  () => route.path,
  () => {
    mermaid?.refresh();
  },
  { flush: 'post' },
);

onUnmounted(() => {
  mermaid?.uninstall();
  uninstall?.();
});
</script>

<template>
  <DefaultLayout />
</template>
