<script lang="ts">
	import { t, type MessageKey } from '#lib/i18n/index.svelte.js';
	import Notice from '#lib/ui/Notice.svelte';
	import OutputBox from '#lib/ui/OutputBox.svelte';
	import {
		DEFAULT_OPTIONS,
		MAX_REDACT_BYTES,
		MAX_REDACT_CHARS,
		REDACT_FORMATS,
		redact,
		totalCount,
		type RedactCounts,
		type RedactFormat,
		type RedactOptions,
		type RedactResult
	} from './redact';

	const SAMPLE = `{
  "name": "Ada Lovelace",
  "email": "ada@example.com",
  "password": "hunter2",
  "ip": "198.51.100.23",
  "note": "ping 127.0.0.1"
}`;

	const FORMAT_LABELS: Record<RedactFormat, MessageKey> = {
		auto: 'redact.auto',
		json: 'redact.json',
		jsonl: 'redact.jsonl',
		yaml: 'redact.yaml',
		toml: 'redact.toml',
		csv: 'redact.csv',
		text: 'redact.text'
	};

	const COUNT_ROWS: { field: keyof RedactCounts; key: MessageKey }[] = [
		{ field: 'secret', key: 'redact.count.secret' },
		{ field: 'email', key: 'redact.count.email' },
		{ field: 'phone', key: 'redact.count.phone' },
		{ field: 'ip', key: 'redact.count.ip' },
		{ field: 'document', key: 'redact.count.document' },
		{ field: 'person', key: 'redact.count.person' },
		{ field: 'identifier', key: 'redact.count.identifier' }
	];

	type FileIssue = { type: 'none' } | { type: 'too-big' } | { type: 'unreadable' };

	let input = $state(SAMPLE);
	let format = $state<RedactFormat>('auto');
	let secrets = $state(DEFAULT_OPTIONS.secrets);
	let emails = $state(DEFAULT_OPTIONS.emails);
	let phones = $state(DEFAULT_OPTIONS.phones);
	let network = $state(DEFAULT_OPTIONS.network);
	let documents = $state(DEFAULT_OPTIONS.documents);
	let people = $state(DEFAULT_OPTIONS.people);
	let identifiers = $state(DEFAULT_OPTIONS.identifiers);
	let header = $state(DEFAULT_OPTIONS.header);
	let fileName = $state<string | undefined>(undefined);
	let fileIssue = $state<FileIssue>({ type: 'none' });

	const options = $derived<RedactOptions>({
		secrets,
		emails,
		phones,
		network,
		documents,
		people,
		identifiers,
		header
	});
	const result = $derived(redact(input, format, options, fileName));
	const output = $derived(result.ok ? result.output : '');
	const countItems = $derived.by(() => {
		if (!result.ok) {
			return [];
		}
		const items: { key: MessageKey; value: string }[] = [];
		for (const row of COUNT_ROWS) {
			const value = result.counts[row.field];
			if (value > 0) {
				items.push({ key: row.key, value: String(value) });
			}
		}
		if (items.length > 0) {
			items.push({ key: 'redact.total', value: String(totalCount(result.counts)) });
		}
		return items;
	});

	function isFormat(value: string): value is RedactFormat {
		for (const item of REDACT_FORMATS) {
			if (item === value) {
				return true;
			}
		}
		return false;
	}

	function errorText(failure: Extract<RedactResult, { ok: false }>): string {
		if (failure.kind === 'too-big') {
			return t('redact.tooBig');
		}
		if (failure.kind === 'multi') {
			return t('redact.errMulti');
		}
		if (failure.kind === 'toml-root') {
			return t('redact.errToml');
		}
		if (failure.kind === 'unsupported') {
			return t('redact.errUnsupported', { message: failure.message ?? '' });
		}
		const where =
			failure.line !== undefined && failure.column !== undefined
				? ` ${t('redact.errAt', { line: failure.line, column: failure.column })}`
				: '';
		return `${t('redact.errParse', { message: failure.message ?? '' })}${where}`;
	}

	function clearInput(): void {
		input = '';
		fileName = undefined;
		fileIssue = { type: 'none' };
	}

	async function pickFile(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
		const file = event.currentTarget.files?.[0];
		event.currentTarget.value = '';
		if (file === undefined) {
			return;
		}
		if (file.size > MAX_REDACT_BYTES) {
			fileIssue = { type: 'too-big' };
			return;
		}
		try {
			const text = await file.text();
			if (text.length > MAX_REDACT_CHARS) {
				fileIssue = { type: 'too-big' };
				return;
			}
			fileName = file.name;
			input = text;
			fileIssue = { type: 'none' };
		} catch {
			fileIssue = { type: 'unreadable' };
		}
	}
</script>

<div class="stack">
	<div class="panel">
		<div class="panel-head">
			<label for="redact-input">{t('common.input')}</label>
			<label class="btn small file-pick">
				{t('b64.pickFile')}
				<input id="redact-file" type="file" accept=".json,.jsonl,.ndjson,.yaml,.yml,.toml,.csv,.tsv,.txt,.log,.env,text/plain,application/json" onchange={pickFile} />
			</label>
			<button type="button" class="btn small" onclick={clearInput}>{t('common.clear')}</button>
		</div>
		<textarea
			id="redact-input"
			class="area"
			rows="12"
			bind:value={input}
			spellcheck="false"
			autocomplete="off"
			aria-invalid={!result.ok && result.kind !== 'empty' ? 'true' : undefined}
			oninput={() => {
				fileIssue = { type: 'none' };
			}}
		></textarea>
	</div>

	<div class="panel">
		<div class="fields">
			<div class="field">
				<label for="redact-format">{t('redact.format')}</label>
				<select
					id="redact-format"
					class="input"
					value={format}
					onchange={(event) => {
						const value = event.currentTarget.value;
						if (isFormat(value)) {
							format = value;
						}
					}}
				>
					{#each REDACT_FORMATS as item (item)}
						<option value={item}>{t(FORMAT_LABELS[item])}</option>
					{/each}
				</select>
			</div>
		</div>
		<div class="row">
			<label class="check">
				<input id="redact-secrets" type="checkbox" bind:checked={secrets} />
				<span>{t('redact.secrets')}</span>
			</label>
			<label class="check">
				<input id="redact-emails" type="checkbox" bind:checked={emails} />
				<span>{t('redact.emails')}</span>
			</label>
			<label class="check">
				<input id="redact-phones" type="checkbox" bind:checked={phones} />
				<span>{t('redact.phones')}</span>
			</label>
			<label class="check">
				<input id="redact-network" type="checkbox" bind:checked={network} />
				<span>{t('redact.network')}</span>
			</label>
			<label class="check">
				<input id="redact-documents" type="checkbox" bind:checked={documents} />
				<span>{t('redact.documents')}</span>
			</label>
			<label class="check">
				<input id="redact-people" type="checkbox" bind:checked={people} />
				<span>{t('redact.people')}</span>
			</label>
			<label class="check">
				<input id="redact-identifiers" type="checkbox" bind:checked={identifiers} />
				<span>{t('redact.identifiers')}</span>
			</label>
			<label class="check">
				<input id="redact-header" type="checkbox" bind:checked={header} />
				<span>{t('redact.header')}</span>
			</label>
		</div>
		<p class="small-text muted">{t('redact.hint')}</p>
		<p class="small-text muted">{t('redact.limits')}</p>
	</div>

	{#if fileIssue.type === 'too-big'}
		<Notice tone="error">{t('redact.tooBig')}</Notice>
	{:else if fileIssue.type === 'unreadable'}
		<Notice tone="error">{t('redact.unreadable')}</Notice>
	{:else if !result.ok && result.kind === 'empty'}
		<Notice tone="info">{t('redact.empty')}</Notice>
	{:else if !result.ok}
		<Notice tone="error">{errorText(result)}</Notice>
	{:else if countItems.length === 0}
		<Notice tone="info">{t('redact.nothing')}</Notice>
	{/if}

	{#if result.ok}
		<p id="redact-detected" class="small-text muted">{t('redact.detected', { format: t(FORMAT_LABELS[result.format]) })}</p>
	{/if}

	<OutputBox id="redact-output" label={t('common.output')} value={output} rows={12} />

	{#if countItems.length > 0}
		<div class="panel">
			<ul id="redact-counts" class="results">
				{#each countItems as item (item.key)}
					<li>
						<span class="results-label">{t(item.key)}</span>
						<code class="results-value">{item.value}</code>
					</li>
				{/each}
			</ul>
		</div>
	{/if}
</div>
