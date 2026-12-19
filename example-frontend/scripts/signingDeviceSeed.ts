/**
 * E5 seed: the spots the device harness places on the signing envelope. The flow in
 * `.maestro/flows/signing/device.yaml` names these ids literally and the config test checks
 * that it reaches every one with the control its type renders. No value here is secret.
 */

export interface DeviceSeedSpot {
  h: number;
  id: string;
  label: string;
  page: number;
  type: "date" | "initials" | "signature" | "text";
  w: number;
  x: number;
  y: number;
}

/** One spot of each field type, in bounds and not overlapping, on the first page. */
export const DEVICE_SIGN_SPOTS: DeviceSeedSpot[] = [
  {h: 0.06, id: "sig", label: "Your signature", page: 0, type: "signature", w: 0.4, x: 0.1, y: 0.1},
  {h: 0.06, id: "ini", label: "Your initials", page: 0, type: "initials", w: 0.15, x: 0.1, y: 0.25},
  {h: 0.04, id: "dat", label: "Date signed", page: 0, type: "date", w: 0.25, x: 0.1, y: 0.4},
  {h: 0.04, id: "txt", label: "Company name", page: 0, type: "text", w: 0.4, x: 0.1, y: 0.55},
];

/** The declined envelope needs only its required signature. */
export const DEVICE_DECLINE_SPOTS: DeviceSeedSpot[] = [DEVICE_SIGN_SPOTS[0]];
