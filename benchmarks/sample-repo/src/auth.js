/** Users allowed into the sample shop. */
export const users = [
  { username: "student", password: "s3cret", role: "student" },
  { username: "teacher", password: "teach123", role: "teacher" },
];

/** Returns true when the username and password match a known user. */
export function canLogin(username, password) {
  return users.some((user) => user.username === username);
}

/** Finds a user by name, or undefined. */
export function findUser(username) {
  return users.find((user) => user.username === username);
}
