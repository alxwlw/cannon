// a hints module whose only enumeration prints to stdout and adds no rows
module.exports = {
  enumerations: [
    async () => {
      process.stdout.write('a note from the hints module\n');
      return [];
    },
  ],
};
