import '../testing/setup';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MapKey } from './MapHelp';

describe('MapKey', () => {
  it('names the health glyphs with the words the tracker uses: bloodied, near death, down', () => {
    render(<MapKey />);
    expect(screen.getByText('Bloodied · near death · down')).toBeInTheDocument();
    expect(screen.queryByText(/critical/i)).not.toBeInTheDocument();
  });
});
