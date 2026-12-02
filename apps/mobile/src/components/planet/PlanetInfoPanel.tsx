import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { cargoVolumeOf, type CargoVolumes } from '../../utils/planetCargo';
import { COLORS } from '../../theme';
import { KV, Panel } from '../ui';
import type { PlanetData } from './types';

/**
 * Planet Information (3.0 E4, registry key `planet.info`). Overview › the
 * description, population, storage and garrison lines; the owner gets the ✎
 * rename affordance in the header.
 */
export const PlanetInfoPanel: React.FC<{
  planet: PlanetData;
  shipCargoVolumes: CargoVolumes | null;
  isPlanetOwner: boolean;
  onRename: () => void;
}> = ({ planet, shipCargoVolumes, isPlanetOwner, onRename }) => {
  const storageUsed = cargoVolumeOf(planet.storage, shipCargoVolumes);
  const storagePercent = (storageUsed / planet.storageCap) * 100;
  return (
    <Panel
      title="Planet Information"
      panelKey="planet.info"
      emoji="🪐"
      subtitle={planet.description || undefined}
      headerRight={
        isPlanetOwner ? (
          <TouchableOpacity onPress={onRename} accessibilityLabel="Rename planet" accessibilityRole="button" hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Text style={styles.rename}>✎</Text>
          </TouchableOpacity>
        ) : undefined
      }
    >
      <KV label="Population" value={`${planet.population}/${planet.populationCap}`} />
      <KV label="Storage" value={`${storageUsed}/${planet.storageCap} (${storagePercent.toFixed(0)}%)`} warn={storagePercent > 90} />
      <KV label="Garrison" value={`${planet.garrison.fighters}/${planet.garrison.fightersCap} fighters`} />
    </Panel>
  );
};

const styles = StyleSheet.create({
  rename: { color: COLORS.TEAL, fontSize: 16, marginLeft: 8 },
});
