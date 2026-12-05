import { kindOf } from './kind';

describe('kindOf', () => {
  it('maps legacy action names and passes the rest through, prototype names included', () => {
    expect(['contract.a', 'provision.b', 'import.c', 'invoke.d', 'toString.e', 'constructor.f'].map(kindOf)).toEqual([
      'deploy',
      'clone',
      'pull',
      'invoke',
      'toString',
      'constructor',
    ]);
  });
});
