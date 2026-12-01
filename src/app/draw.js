const defaultCounts = {
  1: [0, 0],
  10: [1, 2]
};
function validCounts(total, gold, purple) {
  return (total === 1 || total === 10) && [gold, purple].every((value) => Number.isInteger(value) && value >= 0) && gold + purple <= total;
}
export {
  defaultCounts,
  validCounts
};
