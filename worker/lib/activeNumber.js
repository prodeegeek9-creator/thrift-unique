// Which of Vendwyze's own WhatsApp numbers is in use, as last read from the
// database (lib/platformNumbers.js). On its own, with nothing imported, so
// that config() can ask it without a circle.

let numbers = [];

export const platformNumbers = () => numbers;
export const activeNumber = () => numbers.find((n) => n.active) ?? null;
export const setPlatformNumbers = (next) => {
  numbers = next;
};
