import { makeAnsiStripper } from './ansi';

// Effect's env provider treats an empty variable as unset, so do the same.
const isSet = (value: string | undefined) =>
	value !== undefined && value !== '';

export const colorEnabled = (options: {
	readonly forceColor: string | undefined;
	readonly noColor: string | undefined;
	readonly isTerminal: boolean;
}) => {
	if (options.forceColor === '0' || options.forceColor === 'false')
		return false;
	if (isSet(options.forceColor)) return true;
	return options.isTerminal && !isSet(options.noColor);
};

const sgr = (enabled: boolean, code: string) => (text: string) =>
	enabled && text !== '' ? `\x1b[${code}m${text}\x1b[0m` : text;

export const makeStyle = (enabled: boolean) => ({
	bold: sgr(enabled, '1'),
	dim: sgr(enabled, '2'),
	red: sgr(enabled, '31'),
	green: sgr(enabled, '32'),
	yellow: sgr(enabled, '33'),
	magenta: sgr(enabled, '35'),
	cyan: sgr(enabled, '36'),
});

export type Style = ReturnType<typeof makeStyle>;

export const visibleLength = (text: string) =>
	Array.from(makeAnsiStripper()(text)).length;

export const padEnd = (text: string, width: number) =>
	`${text}${' '.repeat(Math.max(0, width - visibleLength(text)))}`;

export const padStart = (text: string, width: number) =>
	`${' '.repeat(Math.max(0, width - visibleLength(text)))}${text}`;
