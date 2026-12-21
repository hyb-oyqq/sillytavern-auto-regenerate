export function registerGenerationEvents(eventSource, eventTypes, { onStarted, onEnded }) {
    // SillyTavern awaits listeners sequentially. Run first and return the async check
    // so another extension cannot replace the reply before it is evaluated.
    eventSource.makeFirst(eventTypes.GENERATION_STARTED, onStarted);
    eventSource.makeFirst(eventTypes.GENERATION_ENDED, onEnded);
}
