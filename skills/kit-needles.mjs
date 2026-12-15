// Forbidden strings are built from pieces so this file never contains them.
export const NEEDLES = [
  { text: ["skill", "sync"].join(""), ignoreCase: true },
  { text: ["/ss", "-"].join(""), ignoreCase: false },
  { text: ["Lifeway", "IT"].join(""), ignoreCase: true },
  { text: ["DCD", "-"].join(""), ignoreCase: false },
  { text: ["Den", "Mercs"].join(""), ignoreCase: true },
  { text: ["/Us", "ers/"].join(""), ignoreCase: false },
];
