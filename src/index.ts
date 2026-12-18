// All companies Saanvi can call for. To add a company:
//   1. Copy vucare.ts to <name>.ts and change only the company details and script.
//   2. Import it below and add it to COMPANIES.
// It then shows up on the dashboard automatically.
import type { Company } from './saanvi';
import { skyup } from './skyup';
import { vucare } from './vucare';

export const COMPANIES: Company[] = [skyup, vucare];

export const findCompany = (id: string): Company | undefined => COMPANIES.find((c) => c.id === id);

export type { Company } from './saanvi';
export { buildSaanviPrompt, greetingInstruction } from './saanvi';
