import React from 'react';
import { Box, Button, Toolbar, Typography } from '@mui/material';
import { Delete as DeleteIcon } from '@mui/icons-material';

export interface SelectionToolbarProps {
  selectedCount: number;
  /** Plural noun for the rows, e.g. "items". */
  noun: string;
  /** Singular noun, used when exactly one row is selected. */
  nounSingular?: string;
  onDelete: () => void;
  onClear: () => void;
  disabled?: boolean;
}

/**
 * The bar that appears above a table once rows are ticked.
 *
 * Takes no space at all when nothing is selected, so a table that is only being
 * read looks exactly as it did before selection existed.
 */
export const SelectionToolbar: React.FC<SelectionToolbarProps> = ({
  selectedCount,
  noun,
  nounSingular,
  onDelete,
  onClear,
  disabled = false
}) => {
  if (selectedCount === 0) {
    return null;
  }

  const label = selectedCount === 1 ? nounSingular || noun : noun;

  return (
    <Toolbar
      variant="dense"
      sx={{
        mb: 1,
        borderRadius: 1,
        backgroundColor: 'action.selected',
        gap: 1
      }}
    >
      <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
        {selectedCount} {label} selected
      </Typography>

      <Box sx={{ flexGrow: 1 }} />

      <Button size="small" onClick={onClear} disabled={disabled}>
        Clear
      </Button>
      <Button
        size="small"
        color="error"
        variant="contained"
        startIcon={<DeleteIcon />}
        onClick={onDelete}
        disabled={disabled}
      >
        Delete selected
      </Button>
    </Toolbar>
  );
};

export default SelectionToolbar;
