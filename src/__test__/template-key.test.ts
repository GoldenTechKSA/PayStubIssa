import { describe, it, expect } from '@jest/globals';
import { templateKeyOf } from '../utils/template-key';

describe('templateKeyOf', () => {
  it('reads the template folder name from a config path', () => {
    expect(templateKeyOf('/configs/template-simple/paystub-config.xml')).toBe('template-simple');
    expect(templateKeyOf('/configs/template-blue-panels/paystub-config.xml')).toBe('template-blue-panels');
  });

  it('is null when there is no template folder', () => {
    expect(templateKeyOf(undefined)).toBeNull();
    expect(templateKeyOf(null)).toBeNull();
    expect(templateKeyOf('/x/y.xml')).toBeNull();
  });
});
