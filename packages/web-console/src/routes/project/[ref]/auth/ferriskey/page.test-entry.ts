import { mount, unmount } from "svelte";
import Page from "./+page.svelte";
import { recordedCalls, setFerrisKeyTestHandler } from "./page.test-network";

export { recordedCalls, setFerrisKeyTestHandler };
export const mountPage = (target: HTMLElement) => mount(Page, { target });
export const unmountPage = (instance: object) => unmount(instance);
