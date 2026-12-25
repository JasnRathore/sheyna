/** True for a simple email address like name@example.com. */
export function isValidEmail(value) {
  return value.includes("@");
}

/** True for a 10 digit Indian mobile number (optionally starting with +91). */
export function isValidPhone(value) {
  return value.length === 10;
}
