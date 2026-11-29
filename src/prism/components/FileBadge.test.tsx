import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { FileBadge } from './FileBadge';

afterEach(cleanup);

describe('FileBadge', () => {
  it('renders CAD / 3D, scientific data, image, Office, and CSV badges cleanly', () => {
    render(
      <div>
        <FileBadge kind="file" language="x_t" name="tundish model.x_t" />
        <FileBadge kind="file" language="stl" name="tundish-solidworks.STL" />
        <FileBadge kind="file" language="npz" name="steady_field.npz" />
        <FileBadge kind="file" language="joblib" name="scaler.joblib" />
        <FileBadge kind="file" language="docx" name="paper.docx" />
        <FileBadge kind="image" language="png" name="plot.png" />
        <FileBadge kind="code" language="csv" name="mesh_coordinate_audit_192.csv" />
      </div>
    );

    expect(screen.getByText('X_T')).toBeTruthy();
    expect(screen.getByText('STL')).toBeTruthy();
    expect(screen.getByText('NPZ')).toBeTruthy();
    expect(screen.getByText('JBL')).toBeTruthy();
    expect(screen.getByText('DOC')).toBeTruthy();
    expect(screen.getByText('PNG')).toBeTruthy();
    expect(screen.getByText('CSV')).toBeTruthy();
  });
});
