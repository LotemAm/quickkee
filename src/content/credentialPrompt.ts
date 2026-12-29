import type { CredentialPromptCommit, CredentialPromptMetadata } from '../shared/messages';
import { loadSettings } from '../shared/settings';
import { CREDENTIAL_CAPTURE_TTL_MS } from '../shared/credentialCapture';
import { resolvesDark, shadowPalette } from './shadowPalette';

export interface CredentialPromptHandlers {
  commit(request: CredentialPromptCommit): Promise<boolean>;
  dismiss(captureId: string): Promise<void> | void;
}

interface CredentialPromptOptions {
  doc?: Document;
  trustedAction?: (event: Event) => boolean;
}

export class CredentialPrompt {
  private readonly doc: Document;
  private readonly trustedAction: (event: Event) => boolean;
  private host: HTMLElement | null = null;
  private root: ShadowRoot | null = null;
  private metadata: CredentialPromptMetadata | null = null;
  private handlers: CredentialPromptHandlers | null = null;
  private dark = false;
  private themeLoaded = false;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: CredentialPromptOptions = {}) {
    this.doc = options.doc ?? document;
    this.trustedAction = options.trustedAction ?? (event => event.isTrusted);
  }

  show(metadata: CredentialPromptMetadata, handlers: CredentialPromptHandlers): void {
    this.hide();
    const host = this.doc.createElement('div');
    host.setAttribute('data-quickkee-credential-prompt', 'true');
    host.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;max-width:calc(100vw - 32px)';
    this.host = host;
    this.root = host.attachShadow({ mode: 'closed' });
    this.metadata = metadata;
    this.handlers = handlers;
    this.doc.body.appendChild(host);
    this.render(metadata, handlers);
    if (!this.themeLoaded) {
      // Read settings once, on first show, so frames that never show a prompt do no storage I/O.
      this.themeLoaded = true;
      void loadSettings().then(settings => {
        this.dark = resolvesDark(settings.theme, this.doc.defaultView);
        const style = this.root?.querySelector('style');
        if (style) style.textContent = this.styles();
      }).catch(() => {});
    }
    this.doc.addEventListener('keydown', this.onKeydown, true);
    this.expiryTimer = setTimeout(() => this.dismiss(), CREDENTIAL_CAPTURE_TTL_MS);
  }

  isVisible(): boolean { return this.host !== null; }

  hide(): void {
    this.doc.removeEventListener('keydown', this.onKeydown, true);
    if (this.expiryTimer) { clearTimeout(this.expiryTimer); this.expiryTimer = null; }
    this.host?.remove();
    this.host = null;
    this.root = null;
    this.metadata = null;
    this.handlers = null;
  }

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !this.trustedAction(event) || !this.metadata) return;
    event.preventDefault();
    this.dismiss();
  };

  private dismiss(): void {
    const metadata = this.metadata;
    const handlers = this.handlers;
    if (!metadata || !handlers) return;
    this.hide();
    void handlers.dismiss(metadata.captureId);
  }

  private styles(): string {
    const palette = shadowPalette(this.dark);
    return `
      *{box-sizing:border-box}
      .panel{width:320px;max-width:calc(100vw - 32px);padding:14px;background:${palette.bg};color:${palette.text};
        border:1px solid ${palette.border};border-radius:10px;box-shadow:${palette.shadow};font:13px/1.45 system-ui,-apple-system,sans-serif}
      h2{font-size:15px;line-height:1.3;margin:0 0 6px}.site,.destination{overflow-wrap:anywhere}.site{color:${palette.muted};margin:0 0 10px}
      .destination{margin:0 0 10px}.username{color:${palette.muted}}
      label{display:block;font-weight:600;margin:0 0 5px}input,select{width:100%;padding:7px 9px;margin:0 0 10px;border:1px solid ${palette.border};
        border-radius:7px;background:${palette.bg};color:${palette.text};font:inherit;outline:none}input:focus,select:focus{box-shadow:0 0 0 3px ${palette.ring}}
      .actions{display:flex;gap:8px;justify-content:flex-end}.actions button{border:0;border-radius:7px;padding:7px 11px;font:600 13px system-ui;cursor:pointer}
      .primary{background:${palette.primary};color:${palette.primaryOn}}.secondary{background:${palette.hover};color:${palette.text}}
      button:disabled{opacity:.55;cursor:not-allowed}.status{min-height:19px;margin:8px 0 0;color:${palette.muted}}.status.error{color:${palette.dangerText}}
    `;
  }

  private render(metadata: CredentialPromptMetadata, handlers: CredentialPromptHandlers): void {
    if (!this.root) return;
    const style = this.doc.createElement('style');
    style.textContent = this.styles();
    const panel = this.doc.createElement('section');
    panel.className = 'panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');
    const title = this.doc.createElement('h2');
    title.id = `quickkee-credential-title-${metadata.captureId}`;
    title.textContent = metadata.retry ? 'Try saving again?'
      : metadata.suggestedAction === 'update' ? 'Update this password?'
        : metadata.suggestedAction === 'choose' ? 'Choose where to save this login'
          : 'Save this login?';
    panel.setAttribute('aria-labelledby', title.id);
    panel.appendChild(title);

    const site = this.doc.createElement('p');
    site.className = 'site';
    site.textContent = `${metadata.site} · ${metadata.username || 'No username recorded'}`;
    panel.appendChild(site);

    let selection = '';
    let destinationSelect: HTMLSelectElement | null = null;
    if (metadata.suggestedAction === 'update' && metadata.entries[0]) {
      const destination = this.doc.createElement('p');
      destination.className = 'destination';
      destination.append('Update ');
      const name = this.doc.createElement('strong'); name.textContent = metadata.entries[0].title;
      destination.appendChild(name);
      if (metadata.entries[0].username) {
        const username = this.doc.createElement('span'); username.className = 'username';
        username.textContent = ` (${metadata.entries[0].username})`; destination.appendChild(username);
      }
      panel.appendChild(destination);
    } else if (metadata.suggestedAction === 'choose') {
      const label = this.doc.createElement('label'); label.textContent = 'Destination';
      destinationSelect = this.doc.createElement('select'); destinationSelect.setAttribute('aria-label', 'Credential destination');
      const placeholder = this.doc.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Choose an entry'; placeholder.disabled = true; placeholder.selected = true;
      destinationSelect.appendChild(placeholder);
      for (const entry of metadata.entries) {
        const option = this.doc.createElement('option'); option.value = entry.id;
        option.textContent = entry.username ? `${entry.title} — ${entry.username}` : entry.title;
        destinationSelect.appendChild(option);
      }
      const create = this.doc.createElement('option'); create.value = '__new__'; create.textContent = 'Save as new entry'; destinationSelect.appendChild(create);
      panel.append(label, destinationSelect);
    }

    let newEntryFields: HTMLDivElement | null = null;
    let titleInput: HTMLInputElement | null = null;
    let groupSelect: HTMLSelectElement | null = null;
    if (!metadata.retry && metadata.suggestedAction !== 'update') {
      newEntryFields = this.doc.createElement('div');
      newEntryFields.hidden = metadata.suggestedAction === 'choose';
      const titleLabel = this.doc.createElement('label');
      titleLabel.textContent = 'Entry name';
      titleInput = this.doc.createElement('input');
      titleInput.id = titleLabel.htmlFor = 'entry-name';
      titleInput.autocomplete = 'off';
      titleInput.value = titleInput.placeholder = metadata.site;
      newEntryFields.append(titleLabel, titleInput);

      if (metadata.groups.length > 0) {
        const groupLabel = this.doc.createElement('label'); groupLabel.textContent = 'Group';
        groupSelect = this.doc.createElement('select'); groupSelect.setAttribute('aria-label', 'Group');
        for (const group of metadata.groups) {
          const option = this.doc.createElement('option'); option.value = group.groupId;
          option.textContent = `${'\u00a0\u00a0'.repeat(group.depth)}${group.name}`;
          option.selected = group.groupId === metadata.rootGroupId;
          groupSelect.appendChild(option);
        }
        newEntryFields.append(groupLabel, groupSelect);
      }
      panel.appendChild(newEntryFields);
    }

    const actions = this.doc.createElement('div'); actions.className = 'actions';
    const dismiss = this.doc.createElement('button'); dismiss.type = 'button'; dismiss.className = 'secondary'; dismiss.dataset.action = 'dismiss'; dismiss.textContent = 'Not now';
    const primary = this.doc.createElement('button'); primary.type = 'button'; primary.className = 'primary'; primary.dataset.action = 'primary';
    primary.textContent = metadata.retry ? 'Retry' : metadata.suggestedAction === 'update' ? 'Update' : 'Save';
    primary.disabled = metadata.suggestedAction === 'choose';
    actions.append(dismiss, primary); panel.appendChild(actions);
    const status = this.doc.createElement('p'); status.className = 'status'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); panel.appendChild(status);

    destinationSelect?.addEventListener('change', () => {
      selection = destinationSelect?.value ?? '';
      if (newEntryFields) newEntryFields.hidden = selection !== '__new__';
      primary.disabled = !selection; status.textContent = ''; status.className = 'status';
    });
    dismiss.addEventListener('click', event => { if (this.trustedAction(event)) this.dismiss(); });
    primary.addEventListener('click', event => {
      if (!this.trustedAction(event) || primary.disabled) return;
      primary.disabled = true; dismiss.disabled = true; status.textContent = 'Saving…'; status.className = 'status';
      const request: CredentialPromptCommit = { captureId: metadata.captureId };
      if (metadata.suggestedAction === 'save' || selection === '__new__') {
        request.saveAsNew = true;
        if (titleInput) request.title = titleInput.value;
        if (groupSelect) request.groupId = groupSelect.value;
      }
      else if (metadata.suggestedAction === 'update' && metadata.entries[0]) request.entryId = metadata.entries[0].id;
      else if (selection) request.entryId = selection;
      void handlers.commit(request).then(ok => {
        if (this.metadata?.captureId !== metadata.captureId) return;
        if (ok) { this.hide(); return; }
        primary.disabled = metadata.suggestedAction === 'choose' && !selection;
        dismiss.disabled = false; status.textContent = 'Couldn’t save. Try again.'; status.className = 'status error';
      }).catch(() => {
        if (this.metadata?.captureId !== metadata.captureId) return;
        primary.disabled = metadata.suggestedAction === 'choose' && !selection;
        dismiss.disabled = false; status.textContent = 'Couldn’t save. Try again.'; status.className = 'status error';
      });
    });

    this.root.append(style, panel);
    queueMicrotask(() => { if (this.metadata?.captureId === metadata.captureId) primary.focus(); });
  }
}
